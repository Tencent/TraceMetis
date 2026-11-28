import { randomBytes, timingSafeEqual } from 'node:crypto';
import { open } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createGunzip } from 'node:zlib';
import { faviconLink, panelAssets } from '../assets.js';
import {
  AGENT_FORMATS,
  type AgentFormat,
  type DeletedAnalysis,
  type DetailRequest,
} from '../shared/protocol.js';
import {
  SERVICE_API_PATH,
  type AnalysisLog,
  type AnalysisProfile,
  type ProfileList,
  type ProfileOptions,
  type ServiceAnalysis,
  type ServiceControl,
  type ServiceFileList,
  type ServiceInfo,
  type ServiceLogLevel,
  type ServiceLogs,
  type ServiceResult,
  type ServiceRunState,
  type ServiceStatus,
  type SubmitRequest,
} from '../shared/service.js';
import { HostError } from './host.js';

/**
 * Everything the analysis service needs from the application. The server owns HTTP, access
 * control, uploads and downloads; the host owns profiles, files and analysis runs.
 */
export interface AnalysisServiceHost {
  info(): Promise<ServiceInfo>;
  /** The status without what only the server knows: its address and upload limit. */
  status(): Promise<Omit<ServiceStatus, 'url' | 'host' | 'port' | 'maxUploadBytes'>>;
  setRunState(state: ServiceRunState): Promise<void>;
  /** Service log lines after `after`. */
  logs(after: number): Promise<ServiceLogs>;
  /** Adds a line to the service log. */
  note(level: ServiceLogLevel, text: string): void;
  options(): Promise<ProfileOptions>;
  profiles(): Promise<ProfileList>;
  /** Saves the profile under `profile.name`; a different `name` renames that profile. */
  saveProfile(name: string, profile: AnalysisProfile): Promise<ProfileList>;
  deleteProfile(name: string): Promise<ProfileList>;
  setDefaultProfile(name: string): Promise<ProfileList>;
  /** Stores the uploaded log and starts its analysis, or queues it. */
  submit(request: SubmitRequest, log: AsyncIterable<Uint8Array>): Promise<ServiceAnalysis>;
  analyses(): Promise<readonly ServiceAnalysis[]>;
  analysis(id: string): Promise<ServiceAnalysis>;
  result(id: string): Promise<ServiceResult>;
  control(id: string, action: ServiceControl): Promise<ServiceAnalysis>;
  requestDetails(id: string, request: DetailRequest): Promise<ServiceAnalysis>;
  /** Replaces the uploaded log of an analysis that does not run, to continue it with what was added. */
  replaceSource(id: string, log: AsyncIterable<Uint8Array>): Promise<ServiceAnalysis>;
  deleteAnalysis(id: string): Promise<DeletedAnalysis>;
  /** Lines of the analysis's own log after line `after`. */
  log(id: string, after: number): Promise<AnalysisLog>;
  exportPage(id: string): Promise<{ readonly filename: string; readonly html: string }>;
  files(id: string): Promise<ServiceFileList>;
  /** The absolute path of `path` inside the analysis directory; a path outside it is refused. */
  file(id: string, path: string): Promise<string>;
}

export interface AnalysisServiceOptions {
  /** Bind address. Defaults to loopback; other addresses expose the service to the network. */
  readonly host?: string;
  /** Defaults to an OS-assigned port. */
  readonly port?: number;
  /** Use an OS-assigned port when `port` is taken. */
  readonly fallback?: boolean;
  /** Access token; generated when omitted. */
  readonly token?: string;
  /** Largest log an upload may carry once decompressed, in bytes. */
  readonly maxUploadBytes?: number;
}

export interface AnalysisServiceServer {
  /** The API's address. */
  readonly url: string;
  /** The control panel's address without credentials. */
  readonly panelUrl: string;
  /** Opens the control panel and stores the access token in a cookie. */
  readonly loginUrl: string;
  readonly port: number;
  readonly token: string;
  close(): Promise<void>;
}

export const DEFAULT_MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
const MAX_BODY = 256 * 1024;
const MAX_TARGETS = 1000;
const loopback = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const formats = new Set<AgentFormat>(AGENT_FORMATS);
const PROFILE_NAME = /^[a-zA-Z][\w-]{0,63}$/;

const shell = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>TraceMetis analysis service</title>${faviconLink}<link rel="stylesheet" href="/app.css"></head>
<body><div id="app"></div><script src="/panel.js"></script></body></html>\n`;

const security = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'x-frame-options': 'DENY',
};

const panelPolicy =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; " +
  "frame-ancestors 'none'";

function send(
  res: ServerResponse,
  status: number,
  body: string | Uint8Array,
  type: string,
  headers: Record<string, string> = {},
) {
  res.writeHead(status, {
    ...security,
    'content-type': type,
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(body);
}

const json = (res: ServerResponse, status: number, value: unknown) =>
  send(res, status, JSON.stringify(value), 'application/json; charset=utf-8');

const fail = (res: ServerResponse, status: number, message: string) =>
  json(res, status, { error: { message } });

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HostError('Request body is too large', 413);
    chunks.push(chunk);
  }
  if (!size) return undefined;
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? ''))
    throw new HostError('Request body must be JSON');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HostError('Request body is not valid JSON');
  }
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new HostError('Expected a JSON object');
  return value as Record<string, unknown>;
}

/** The request body as a log, decompressed when sent with gzip, up to `max` bytes. */
async function* upload(req: IncomingMessage, max: number): AsyncGenerator<Uint8Array> {
  const encoding = (req.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
  if (encoding !== 'identity' && encoding !== 'gzip')
    throw new HostError('content-encoding must be gzip or identity');
  const declared = Number(req.headers['content-length']);
  if (encoding === 'identity' && Number.isFinite(declared) && declared > max)
    throw new HostError(`The log is larger than the ${max} bytes this service accepts`, 413);
  const source: AsyncIterable<Buffer> = encoding === 'gzip' ? req.pipe(createGunzip()) : req;
  let size = 0;
  try {
    for await (const chunk of source) {
      size += chunk.length;
      if (size > max)
        throw new HostError(`The log is larger than the ${max} bytes this service accepts`, 413);
      yield chunk;
    }
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError('The upload could not be read: ' + (error as Error).message);
  }
  if (!size) throw new HostError('The request carries no log');
}

const flag = (value: string | null, name: string): boolean | undefined => {
  if (value === null || value === '') return undefined;
  if (value === 'true' || value === 'all') return true;
  if (value === 'false' || value === 'none') return false;
  throw new HostError(`${name} must be true or false`);
};

function submitRequest(query: URLSearchParams): SubmitRequest {
  const format = query.get('format') || undefined;
  if (format !== undefined && !formats.has(format as AgentFormat))
    throw new HostError('format must be one of ' + [...formats].join(', '));
  const profile = query.get('profile') || undefined;
  if (profile !== undefined && !PROFILE_NAME.test(profile))
    throw new HostError('profile must name an analysis profile');
  const title = query.get('title')?.trim() || undefined;
  if (title !== undefined && (title.length > 500 || /[\r\n\0]/u.test(title)))
    throw new HostError('title must be one line of at most 500 characters');
  const language = query.get('language') || undefined;
  if (language !== undefined && language !== 'en' && language !== 'zh')
    throw new HostError('language must be en or zh');
  const details = flag(query.get('details'), 'details');
  return {
    ...(format ? { format: format as AgentFormat } : {}),
    ...(profile ? { profile } : {}),
    ...(title ? { title } : {}),
    ...(language ? { language } : {}),
    ...(details !== undefined ? { details } : {}),
  };
}

const after = (query: URLSearchParams) => {
  const value = Number(query.get('after') ?? 0);
  if (!Number.isSafeInteger(value) || value < 0) throw new HostError('after must be a line number');
  return value;
};

/**
 * Serves the analysis API under `/api/v1/tracemetis` and the control panel at `/`. Every API
 * request needs the access token: as `Authorization: Bearer`, or the cookie the panel keeps after
 * it was opened with `?token=`. On a loopback address the Host header must name this server, so
 * a page on another site cannot reach it through DNS rebinding.
 */
export async function startAnalysisService(
  host: AnalysisServiceHost,
  options: AnalysisServiceOptions = {},
): Promise<AnalysisServiceServer> {
  const token = options.token ?? randomBytes(24).toString('base64url');
  const secret = Buffer.from(token);
  const bind = options.host ?? '127.0.0.1';
  const local = loopback.has(bind);
  const maxUpload = options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  let port = 0;
  let cookie = '';
  let apiUrl = '';

  const matches = (value: string | undefined) => {
    if (!value) return false;
    const candidate = Buffer.from(value);
    return candidate.length === secret.length && timingSafeEqual(candidate, secret);
  };

  const authorized = (req: IncomingMessage) => {
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (matches(bearer)) return true;
    for (const part of (req.headers.cookie ?? '').split(';')) {
      const [name, ...rest] = part.trim().split('=');
      if (name === cookie && matches(rest.join('='))) return true;
    }
    return false;
  };

  const allowedHost = (value: string | undefined) => {
    if (!local) return true;
    if (!value) return false;
    const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(value);
    return !!match && loopback.has(match[1]!.toLowerCase()) && Number(match[2] ?? 80) === port;
  };

  const sameOrigin = (req: IncomingMessage) => {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      const url = new URL(origin);
      return (
        url.protocol === 'http:' && (local ? allowedHost(url.host) : url.host === req.headers.host)
      );
    } catch {
      return false;
    }
  };

  /** The change time sent is that of the bytes sent, even when a writer replaces the file. */
  async function sendFile(res: ServerResponse, path: string) {
    const handle = await open(path, 'r').catch(() => {
      throw new HostError('No such file', 404);
    });
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new HostError('No such file', 404);
      res.writeHead(200, {
        ...security,
        'content-type': 'application/octet-stream',
        'cache-control': 'no-store',
        'content-length': String(info.size),
        'x-tracemetis-mtime': String(info.mtimeMs),
      });
      await new Promise<void>((resolve, reject) => {
        const stream = handle.createReadStream({ autoClose: false, end: info.size - 1 });
        stream.on('error', reject);
        res.on('close', resolve);
        if (!info.size) {
          res.end();
          return;
        }
        stream.pipe(res);
      });
    } finally {
      await handle.close();
    }
  }

  async function api(
    req: IncomingMessage,
    res: ServerResponse,
    path: string[],
    query: URLSearchParams,
  ) {
    const method = req.method ?? 'GET';
    const [resource, id, sub] = path;
    if (resource === 'analyses' && id && sub === 'files' && path.length > 3) {
      if (method !== 'GET') return fail(res, 405, 'Method not allowed');
      const parts = path.slice(3);
      if (parts.some((p) => !p || p === '.' || p === '..' || /[\0/\\]/u.test(p)))
        throw new HostError('Invalid file path');
      return sendFile(res, await host.file(id, parts.join('/')));
    }
    const route = `${method} ${[resource, id && ':id', sub].filter(Boolean).join('/')}`;
    switch (route) {
      case 'GET ':
        return json(res, 200, await host.info());
      case 'GET options':
        return json(res, 200, await host.options());
      case 'GET service':
        return json(res, 200, {
          ...(await host.status()),
          url: apiUrl,
          host: bind,
          port,
          maxUploadBytes: maxUpload,
        } satisfies ServiceStatus);
      case 'POST service/:id': {
        await body(req);
        if (id !== 'pause' && id !== 'resume') break;
        await host.setRunState(id === 'pause' ? 'paused' : 'running');
        return json(res, 200, await host.info());
      }
      case 'GET service/:id':
        if (id !== 'logs') break;
        return json(res, 200, await host.logs(after(query)));
      case 'GET profiles':
        return json(res, 200, await host.profiles());
      case 'GET profiles/:id': {
        const found = (await host.profiles()).profiles.find((p) => p.name === id);
        if (!found) throw new HostError('Unknown profile ' + id!, 404);
        return json(res, 200, found);
      }
      case 'PUT profiles/:id': {
        const input = record(await body(req));
        return json(
          res,
          200,
          await host.saveProfile(id!, { ...input, name: input.name ?? id } as AnalysisProfile),
        );
      }
      case 'DELETE profiles/:id':
        return json(res, 200, await host.deleteProfile(id!));
      case 'POST profiles/:id/default':
        await body(req);
        return json(res, 200, await host.setDefaultProfile(id!));
      case 'GET analyses':
        return json(res, 200, await host.analyses());
      case 'POST analyses': {
        const request = submitRequest(query);
        return json(res, 202, await host.submit(request, upload(req, maxUpload)));
      }
      case 'GET analyses/:id':
        return json(res, 200, await host.analysis(id!));
      case 'DELETE analyses/:id':
        return json(res, 200, await host.deleteAnalysis(id!));
      case 'GET analyses/:id/result':
        return json(res, 200, await host.result(id!));
      case 'GET analyses/:id/files':
        return json(res, 200, await host.files(id!));
      case 'GET analyses/:id/log':
        return json(res, 200, await host.log(id!, after(query)));
      case 'GET analyses/:id/export': {
        const page = await host.exportPage(id!);
        const filename = page.filename.replace(/[^\w.-]+/g, '_');
        return send(res, 200, page.html, 'text/html; charset=utf-8', {
          'content-disposition': `attachment; filename="${filename}"`,
        });
      }
      case 'POST analyses/:id/cancel':
      case 'POST analyses/:id/resume':
        await body(req);
        return json(res, 200, await host.control(id!, sub as ServiceControl));
      case 'POST analyses/:id/details': {
        const { targets } = record(await body(req));
        if (
          targets !== 'all' &&
          !(
            Array.isArray(targets) &&
            targets.length > 0 &&
            targets.length <= MAX_TARGETS &&
            targets.every((t) => typeof t === 'string' && t.length > 0 && t.length <= 512)
          )
        )
          throw new HostError('targets must be "all" or a list of goal and constraint IDs');
        return json(res, 202, await host.requestDetails(id!, { targets }));
      }
      case 'PUT analyses/:id/source':
        return json(res, 200, await host.replaceSource(id!, upload(req, maxUpload)));
    }
    fail(res, 404, 'Not found');
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (!allowedHost(req.headers.host)) return fail(res, 421, 'Unknown host');
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD' && !sameOrigin(req))
      return fail(res, 403, 'Cross-origin request');
    const isApi =
      url.pathname === SERVICE_API_PATH || url.pathname.startsWith(SERVICE_API_PATH + '/');

    const offered = url.searchParams.get('token');
    if (offered !== null && method === 'GET' && !isApi) {
      if (!matches(offered)) return fail(res, 403, 'Invalid access token');
      url.searchParams.delete('token');
      res.writeHead(303, {
        ...security,
        location: url.pathname + url.search,
        'set-cookie': `${cookie}=${token}; HttpOnly; SameSite=Strict; Path=/`,
        'cache-control': 'no-store',
      });
      return res.end();
    }

    if (!isApi) {
      if (url.pathname === '/favicon.ico') return send(res, 204, '', 'image/x-icon');
      const assets = await panelAssets();
      if (url.pathname === '/panel.js')
        return send(res, 200, assets.script, 'text/javascript; charset=utf-8');
      if (url.pathname === '/app.css')
        return send(res, 200, assets.style, 'text/css; charset=utf-8');
      if (url.pathname !== '/') return fail(res, 404, 'Not found');
      return send(res, 200, shell, 'text/html; charset=utf-8', {
        'content-security-policy': panelPolicy,
      });
    }
    if (!authorized(req))
      return fail(res, 401, 'Send the access token that tracemetis serve printed');
    const path = url.pathname
      .slice(SERVICE_API_PATH.length)
      .split('/')
      .filter(Boolean)
      .map(decodeURIComponent);
    await api(req, res, path, url.searchParams);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      const method = req.method ?? 'GET';
      const status = error instanceof HostError ? error.status : 500;
      const message = error instanceof Error ? error.message : String(error);
      const failed = status >= 500 && status !== 503;
      if (method !== 'GET' || failed)
        host.note(failed ? 'error' : 'warn', `${method} ${req.url?.split('?')[0]}: ${message}`);
      if (res.headersSent) {
        res.end();
        return;
      }
      // An upload refused part way must not leave its rest on a connection kept alive.
      res.setHeader('connection', 'close');
      fail(res, status, message);
    });
  });
  server.keepAliveTimeout = 5_000;
  server.requestTimeout = 0;

  const listen = (at: number) =>
    new Promise<number>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve((server.address() as AddressInfo).port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(at, bind);
    });

  try {
    port = await listen(options.port ?? 0);
  } catch (error) {
    if (!options.fallback || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    port = await listen(0);
  }
  cookie = `tracemetis_service_${port}`;
  const shown = local ? '127.0.0.1' : bind.includes(':') ? `[${bind}]` : bind;
  const origin = `http://${shown}:${port}`;
  apiUrl = origin + SERVICE_API_PATH;

  return {
    url: apiUrl,
    panelUrl: origin + '/',
    loginUrl: `${origin}/?token=${token}`,
    port,
    token,
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

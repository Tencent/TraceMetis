import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Action, TimelineFrame } from '@tracemetis/core';
import { appAssets, faviconLink } from '../assets.js';
import {
  AGENT_FORMATS,
  type AgentChoices,
  type AgentFormat,
  type AgentTestRequest,
  type AnalysisControl,
  type AnalysisData,
  type AnalysisEvent,
  type AnalysisSnapshot,
  type CleanUpRequest,
  type ConfigInput,
  type DiscoverModelsRequest,
  type ServiceEvent,
  type ServiceProbeRequest,
  type ServiceSettingInput,
  type StartAnalysesRequest,
  type Theme,
} from '../shared/protocol.js';
import { encodeFrames, frameKey } from '../shared/timeline.js';
import { HostError, type HostEvent, type WebHost } from './host.js';

export interface WebServerOptions {
  /** Bind address. Defaults to loopback; other addresses expose the service to the network. */
  readonly host?: string;
  /** Defaults to an OS-assigned port. */
  readonly port?: number;
  /** Use an OS-assigned port when `port` is taken. */
  readonly fallback?: boolean;
  /** Access token; generated when omitted. */
  readonly token?: string;
}

export interface WebServer {
  /** Address of the app without credentials. */
  readonly url: string;
  /** Opens the app and stores the access token in a cookie. */
  readonly loginUrl: string;
  readonly port: number;
  readonly token: string;
  close(): Promise<void>;
}

const MAX_BODY = 1024 * 1024;
const MAX_TARGETS = 1000;
const MAX_SOURCES = 100;
const loopback = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** The page carries its theme so it does not flash the system's colors before the script runs. */
const shell = (theme: Theme) => `<!doctype html>
<html lang="en"${theme === 'light' || theme === 'dark' ? ` data-theme="${theme}"` : ''}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>TraceMetis</title>${faviconLink}<link rel="stylesheet" href="/app.css"></head>
<body><div id="app"></div><script src="/app.js"></script></body></html>\n`;

const security = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'x-frame-options': 'DENY',
};

const appPolicy =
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
    if (size > MAX_BODY) throw new HostError('Request body is too large');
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

/** An SSH host alias, or undefined for this computer. */
function target(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 255)
    throw new HostError('target must name an SSH host');
  return value;
}

function sse(res: ServerResponse) {
  res.writeHead(200, {
    ...security,
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
  });
  res.write('retry: 2000\n\n');
  return (value: unknown) => res.write(`data: ${JSON.stringify(value)}\n\n`);
}

/** Index of the first action whose grouping differs; actions can grow while a log is written. */
function actionsChangedFrom(before: readonly Action[], after: readonly Action[]): number {
  const n = Math.min(before.length, after.length);
  for (let i = 0; i < n; i++)
    if (before[i]!.id !== after[i]!.id || before[i]!.eventIds.length !== after[i]!.eventIds.length)
      return i;
  return n;
}

function framesChangedFrom(
  before: readonly TimelineFrame[],
  after: readonly TimelineFrame[],
): number {
  const n = Math.min(before.length, after.length);
  for (let i = 0; i < n; i++) if (frameKey(before[i]!) !== frameKey(after[i]!)) return i;
  return n;
}

export function analysisData(snapshot: AnalysisSnapshot): AnalysisData {
  return {
    summary: snapshot.summary,
    actions: snapshot.actions,
    frames: encodeFrames(snapshot.frames),
    ...(snapshot.presentation ? { presentation: snapshot.presentation } : {}),
    ...(snapshot.pendingDetails ? { pendingDetails: snapshot.pendingDetails } : {}),
    ...(snapshot.skippedDetails ? { skippedDetails: snapshot.skippedDetails } : {}),
    ...(snapshot.subagents?.length ? { subagents: snapshot.subagents } : {}),
  };
}

/** Keeps one browser's view of an analysis current by sending only what changed. */
class AnalysisStream {
  private busy = false;
  private dirty = false;
  private closed = false;

  constructor(
    private readonly host: WebHost,
    readonly id: string,
    private last: AnalysisSnapshot,
    private readonly write: (event: AnalysisEvent) => void,
    private readonly end: () => void,
  ) {
    write({ type: 'init', data: analysisData(last) });
  }

  refresh() {
    if (this.closed) return;
    if (this.busy) {
      this.dirty = true;
      return;
    }
    this.busy = true;
    void this.update()
      .catch(() => {
        this.close();
        this.end();
      })
      .finally(() => {
        this.busy = false;
        if (this.dirty && !this.closed) {
          this.dirty = false;
          this.refresh();
        }
      });
  }

  close() {
    this.closed = true;
  }

  private async update() {
    const before = this.last;
    const after = await this.host.analysis(this.id);
    if (this.closed) return;
    this.last = after;
    const frameFrom = framesChangedFrom(before.frames, after.frames);
    if (frameFrom < before.frames.length || frameFrom < after.frames.length)
      this.write({
        type: 'frames',
        from: frameFrom,
        frames: encodeFrames(after.frames.slice(frameFrom), after.frames[frameFrom - 1]),
      });
    const actionFrom = actionsChangedFrom(before.actions, after.actions);
    if (actionFrom < before.actions.length || actionFrom < after.actions.length)
      this.write({ type: 'actions', from: actionFrom, actions: after.actions.slice(actionFrom) });
    if (
      after.presentation &&
      (JSON.stringify(after.presentation) !== JSON.stringify(before.presentation) ||
        JSON.stringify(after.pendingDetails) !== JSON.stringify(before.pendingDetails) ||
        JSON.stringify(after.skippedDetails) !== JSON.stringify(before.skippedDetails))
    )
      this.write({
        type: 'presentation',
        presentation: after.presentation,
        ...(after.pendingDetails ? { pendingDetails: after.pendingDetails } : {}),
        ...(after.skippedDetails ? { skippedDetails: after.skippedDetails } : {}),
      });
    if (JSON.stringify(after.subagents ?? []) !== JSON.stringify(before.subagents ?? []))
      this.write({ type: 'subagents', subagents: after.subagents ?? [] });
    if (JSON.stringify(after.summary) !== JSON.stringify(before.summary))
      this.write({ type: 'summary', summary: after.summary });
  }
}

const formats = new Set<AgentFormat>(AGENT_FORMATS);
const controls = new Set<AnalysisControl>(['cancel', 'resume', 'finish', 'watch']);

/**
 * Serves the app and its API to the local browser. Every API request needs the access token,
 * sent once as `?token=` and then kept in an HttpOnly cookie; the Host header must name this
 * server, so a page on another site cannot reach it through DNS rebinding.
 */
export async function startWebServer(
  host: WebHost,
  options: WebServerOptions = {},
): Promise<WebServer> {
  const assets = await appAssets();
  const token = options.token ?? randomBytes(24).toString('base64url');
  const secret = Buffer.from(token);
  const bind = options.host ?? '127.0.0.1';
  const local = loopback.has(bind);
  const streams = new Set<ServerResponse>();
  const analysisStreams = new Set<AnalysisStream>();
  const globalStreams = new Set<(event: ServiceEvent) => void>();
  let port = 0;
  let cookie = '';

  const unsubscribe = host.subscribe((event: HostEvent) => {
    if (event.type === 'analysis') {
      for (const stream of analysisStreams) if (stream.id === event.id) stream.refresh();
      return;
    }
    for (const write of globalStreams) write(event);
  });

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
      return url.protocol === 'http:' && allowedHost(url.host);
    } catch {
      return false;
    }
  };

  async function api(
    req: IncomingMessage,
    res: ServerResponse,
    path: string[],
    query: URLSearchParams,
  ) {
    const method = req.method ?? 'GET';
    const [resource, id, sub, arg] = path;
    if (resource === 'analyses' && id && sub === 'subagents' && arg) {
      const action = path[4];
      if (method === 'GET' && action === 'actions' && path.length === 5) {
        if (!host.subagentActions) throw new HostError('Subagent actions are unavailable', 501);
        return json(res, 200, await host.subagentActions(id, arg));
      }
      if (method === 'GET' && action === 'actions' && path.length === 6) {
        if (!host.subagentActionDetail)
          throw new HostError('Subagent actions are unavailable', 501);
        const index = Number(path[5]);
        if (!Number.isSafeInteger(index) || index < 1) throw new HostError('Invalid action index');
        return json(res, 200, await host.subagentActionDetail(id, arg, index));
      }
      if (method === 'POST' && action === 'analyze' && path.length === 5) {
        await body(req);
        if (!host.analyzeSubagent) throw new HostError('Subagent analysis is unavailable', 501);
        return json(res, 202, await host.analyzeSubagent(id, arg));
      }
    }
    const route = `${method} ${[
      resource,
      id && (resource === 'analyses' || (resource === 'sessions' && sub) ? ':id' : id),
      sub,
      arg && ':n',
    ]
      .filter(Boolean)
      .join('/')}`;
    switch (route) {
      case 'GET state':
        return json(res, 200, await host.state());
      case 'POST consent': {
        const { granted } = record(await body(req));
        if (typeof granted !== 'boolean') throw new HostError('granted must be a boolean');
        return json(res, 200, await host.setConsent(granted));
      }
      case 'PUT theme': {
        const { theme } = record(await body(req));
        if (theme !== 'auto' && theme !== 'light' && theme !== 'dark')
          throw new HostError('theme must be auto, light or dark');
        return json(res, 200, await host.setTheme(theme));
      }
      case 'GET sessions':
        return json(res, 200, await host.sessions());
      case 'POST sessions/scan': {
        const input = record((await body(req)) ?? {});
        return json(res, 202, await host.scan(target(input.target)));
      }
      case 'POST sessions/import': {
        const input = record(await body(req));
        if (typeof input.path !== 'string' || !input.path.trim())
          throw new HostError('path must be a file path');
        if (input.format !== undefined && !formats.has(input.format as AgentFormat))
          throw new HostError('format must be one of ' + [...formats].join(', '));
        return json(
          res,
          200,
          await host.importSession(
            input.path.trim(),
            input.format as AgentFormat | undefined,
            target(input.target),
          ),
        );
      }
      case 'GET sessions/complete': {
        const typed = query.get('path') ?? '';
        if (typed.length > 4096) throw new HostError('path is too long');
        return json(res, 200, await host.completePath(typed, target(query.get('target'))));
      }
      case 'POST sessions/clean': {
        const input = record(await body(req));
        if (typeof input.days !== 'number' || !Number.isSafeInteger(input.days) || input.days < 0)
          throw new HostError('days must be a whole number of at least 0');
        for (const flag of ['cache', 'mirrors', 'analyses'] as const)
          if (typeof input[flag] !== 'boolean') throw new HostError(flag + ' must be a boolean');
        if (input.dryRun !== undefined && typeof input.dryRun !== 'boolean')
          throw new HostError('dryRun must be a boolean');
        const request: CleanUpRequest = {
          days: input.days,
          cache: input.cache as boolean,
          mirrors: input.mirrors as boolean,
          analyses: input.analyses as boolean,
          ...(input.dryRun ? { dryRun: true } : {}),
        };
        return json(res, 200, await host.cleanUp(request));
      }
      case 'GET ssh/targets':
        return json(res, 200, await host.sshTargets());
      case 'POST sessions/:id/follow': {
        const { follow } = record(await body(req));
        if (typeof follow !== 'boolean') throw new HostError('follow must be a boolean');
        return json(res, 200, await host.followSession(id!, follow));
      }
      case 'GET sessions/:id/actions':
        return json(res, 200, await host.sessionActions(id!));
      case 'GET sessions/:id/actions/:n': {
        const index = Number(arg);
        if (!Number.isSafeInteger(index) || index < 1) throw new HostError('Invalid action index');
        return json(res, 200, await host.sessionActionDetail(id!, index));
      }
      case 'GET analyses':
        return json(res, 200, await host.analyses());
      case 'POST analyses': {
        const input = record(await body(req));
        if (
          !Array.isArray(input.sessions) ||
          !input.sessions.length ||
          !input.sessions.every((s) => typeof s === 'string')
        )
          throw new HostError('sessions must be a non-empty list of session IDs');
        if (input.live !== undefined && typeof input.live !== 'boolean')
          throw new HostError('live must be a boolean');
        if (input.agents !== undefined && (!input.agents || typeof input.agents !== 'object'))
          throw new HostError('agents must describe the agent choices');
        if (input.language !== undefined && typeof input.language !== 'string')
          throw new HostError('language must be a string');
        if (input.details !== undefined && typeof input.details !== 'boolean')
          throw new HostError('details must be a boolean');
        if (input.concurrency !== undefined && typeof input.concurrency !== 'number')
          throw new HostError('concurrency must be a number');
        const service = input.service as { profile?: unknown } | undefined;
        if (
          service !== undefined &&
          (!service ||
            typeof service !== 'object' ||
            (service.profile !== undefined && typeof service.profile !== 'string'))
        )
          throw new HostError('service must name the profile to use, if any');
        const request: StartAnalysesRequest = {
          sessions: input.sessions as string[],
          ...(input.live !== undefined ? { live: input.live } : {}),
          ...(input.agents !== undefined
            ? { agents: input.agents as NonNullable<StartAnalysesRequest['agents']> }
            : {}),
          ...(input.language !== undefined
            ? { language: input.language as NonNullable<StartAnalysesRequest['language']> }
            : {}),
          ...(input.details !== undefined ? { details: input.details } : {}),
          ...(input.concurrency !== undefined ? { concurrency: input.concurrency } : {}),
          ...(service
            ? { service: service.profile ? { profile: service.profile as string } : {} }
            : {}),
        };
        return json(res, 202, await host.startAnalyses(request));
      }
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
      case 'POST analyses/:id': {
        if (id !== 'attach') break;
        const { directory } = record(await body(req));
        if (typeof directory !== 'string' || !directory)
          throw new HostError('directory must be a path');
        return json(res, 200, await host.attach(directory));
      }
      case 'GET analyses/:id':
        return json(res, 200, analysisData(await host.analysis(id!)));
      case 'DELETE analyses/:id':
        return json(res, 200, await host.deleteAnalysis(id!));
      case 'GET analyses/:id/stream':
        return stream(req, res, id!);
      case 'GET analyses/:id/actions/:n': {
        const index = Number(arg);
        if (!Number.isSafeInteger(index) || index < 1) throw new HostError('Invalid action index');
        return json(res, 200, await host.actionDetail(id!, index));
      }
      case 'POST analyses/:id/cancel':
      case 'POST analyses/:id/resume':
      case 'POST analyses/:id/finish':
      case 'POST analyses/:id/watch': {
        await body(req);
        if (!controls.has(sub as AnalysisControl)) break;
        return json(res, 200, await host.control(id!, sub as AnalysisControl));
      }
      case 'GET analyses/:id/export': {
        const page = await host.exportPage(id!);
        const filename = page.filename.replace(/[^\w.-]+/g, '_');
        return send(res, 200, page.html, 'text/html; charset=utf-8', {
          'content-disposition': `attachment; filename="${filename}"`,
        });
      }
      case 'GET analyses/:id/log':
        return json(res, 200, { lines: await host.log(id!) });
      case 'GET config':
        return json(res, 200, await host.config());
      case 'PUT config':
        return json(
          res,
          200,
          await host.saveConfig(record(await body(req)) as unknown as ConfigInput),
        );
      case 'PUT config/sources': {
        const { agent, folders } = record(await body(req));
        if (!formats.has(agent as AgentFormat))
          throw new HostError('agent must be one of ' + [...formats].join(', '));
        if (
          folders !== undefined &&
          folders !== null &&
          !(
            Array.isArray(folders) &&
            folders.length <= MAX_SOURCES &&
            folders.every((f) => typeof f === 'string' && f.length <= 4096)
          )
        )
          throw new HostError(`folders must be a list of at most ${MAX_SOURCES} paths`);
        if (!host.setScanSources) throw new HostError('Sources cannot be changed here', 501);
        return json(
          res,
          200,
          await host.setScanSources({
            agent: agent as AgentFormat,
            ...(Array.isArray(folders) ? { folders: folders as string[] } : {}),
          }),
        );
      }
      case 'PUT config/service': {
        const input = record(await body(req));
        if (!host.saveServiceSettings)
          throw new HostError('The analysis service cannot be set here', 501);
        return json(
          res,
          200,
          await host.saveServiceSettings(input as unknown as ServiceSettingInput),
        );
      }
      case 'POST service/probe': {
        const input = record((await body(req)) ?? {});
        if (input.url !== undefined && typeof input.url !== 'string')
          throw new HostError('url must be an address');
        if (input.token !== undefined && (!input.token || typeof input.token !== 'object'))
          throw new HostError('token must describe the access token');
        if (!host.probeService) throw new HostError('The analysis service is unavailable', 501);
        return json(res, 200, await host.probeService(input as ServiceProbeRequest));
      }
      case 'POST config/models': {
        const { provider } = record(await body(req));
        if (!provider || typeof provider !== 'object')
          throw new HostError('provider must describe a model provider');
        return json(
          res,
          200,
          await host.discoverModels({ provider } as unknown as DiscoverModelsRequest),
        );
      }
      case 'POST config/agent-models': {
        const { client } = record(await body(req));
        if (typeof client !== 'string' || !client) throw new HostError('client must name an agent');
        return json(res, 200, await host.agentModels({ client }));
      }
      case 'POST agents/test': {
        const { agents, dryRun } = record((await body(req)) ?? {});
        if (agents !== undefined && (!agents || typeof agents !== 'object'))
          throw new HostError('agents must describe the agent choices');
        if (dryRun !== undefined && typeof dryRun !== 'boolean')
          throw new HostError('dryRun must be a boolean');
        const request: AgentTestRequest = {
          ...(agents !== undefined ? { agents: agents as AgentChoices } : {}),
          ...(dryRun ? { dryRun } : {}),
        };
        return json(res, 200, await host.testAgents(request));
      }
      case 'POST health': {
        const input = (await body(req)) ?? {};
        const { kind, id } = record(input);
        if (kind === undefined && id === undefined) return json(res, 200, await host.checkHealth());
        if ((kind !== 'agent' && kind !== 'provider') || typeof id !== 'string' || !id)
          throw new HostError('Expected an agent or provider to check');
        return json(res, 200, await host.checkHealth({ kind, id }));
      }
      case 'POST health/install': {
        const { id } = record(await body(req));
        if (!host.installAgent) throw new HostError('Installing agents is unavailable', 501);
        if (typeof id !== 'string' || !id) throw new HostError('id must name an agent');
        // An install takes minutes; a request held that long takes one of the six connections
        // a browser opens to this server, which the pages' event streams mostly fill.
        return json(res, 202, await host.installAgent(id, { background: true }));
      }
      case 'POST health/login': {
        const { id } = record(await body(req));
        if (!host.logInAgent) throw new HostError('Signing in to agents is unavailable', 501);
        if (typeof id !== 'string' || !id) throw new HostError('id must name an agent');
        return json(res, 202, await host.logInAgent(id, { background: true }));
      }
      case 'POST health/cancel': {
        const { id } = record(await body(req));
        if (!host.cancelAgentAction)
          throw new HostError('Signing in to agents is unavailable', 501);
        if (typeof id !== 'string' || !id) throw new HostError('id must name an agent');
        return json(res, 200, await host.cancelAgentAction(id));
      }
      case 'GET events':
        return events(req, res);
    }
    fail(res, 404, 'Not found');
  }

  async function stream(req: IncomingMessage, res: ServerResponse, id: string) {
    const snapshot = await host.analysis(id);
    const write = sse(res);
    streams.add(res);
    const current = new AnalysisStream(host, id, snapshot, write, () => res.end());
    analysisStreams.add(current);
    const keepalive = setInterval(() => res.write(': keepalive\n\n'), 20_000);
    req.on('close', () => {
      clearInterval(keepalive);
      current.close();
      analysisStreams.delete(current);
      streams.delete(res);
    });
    current.refresh();
  }

  async function events(req: IncomingMessage, res: ServerResponse) {
    const write = sse(res);
    streams.add(res);
    globalStreams.add(write);
    const keepalive = setInterval(() => res.write(': keepalive\n\n'), 20_000);
    req.on('close', () => {
      clearInterval(keepalive);
      globalStreams.delete(write);
      streams.delete(res);
    });
    write({ type: 'state', state: await host.state() } satisfies ServiceEvent);
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (!allowedHost(req.headers.host)) return fail(res, 421, 'Unknown host');
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD' && !sameOrigin(req))
      return fail(res, 403, 'Cross-origin request');

    const offered = url.searchParams.get('token');
    if (offered !== null && method === 'GET' && !url.pathname.startsWith('/api/')) {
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

    if (url.pathname === '/app.js')
      return send(res, 200, assets.script, 'text/javascript; charset=utf-8');
    if (url.pathname === '/app.css') return send(res, 200, assets.style, 'text/css; charset=utf-8');
    if (url.pathname === '/streams.js')
      return send(res, 200, assets.streams, 'text/javascript; charset=utf-8', {
        'content-security-policy': "default-src 'none'; connect-src 'self'",
      });
    if (url.pathname === '/favicon.ico') return send(res, 204, '', 'image/x-icon');
    if (!url.pathname.startsWith('/api/')) {
      if (url.pathname !== '/') return fail(res, 404, 'Not found');
      const { theme } = await host.state();
      return send(res, 200, shell(theme), 'text/html; charset=utf-8', {
        'content-security-policy': appPolicy,
      });
    }
    if (!authorized(req)) return fail(res, 401, 'Open the address printed by tracemetis');
    const path = url.pathname
      .slice('/api/'.length)
      .split('/')
      .filter(Boolean)
      .map(decodeURIComponent);
    await api(req, res, path, url.searchParams);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof HostError) return fail(res, error.status, error.message);
      fail(res, 500, error instanceof Error ? error.message : String(error));
    });
  });
  server.keepAliveTimeout = 5_000;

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
    if (!options.fallback || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
      unsubscribe();
      throw error;
    }
    port = await listen(0);
  }
  cookie = `tracemetis_${port}`;
  const shown = local ? '127.0.0.1' : bind.includes(':') ? `[${bind}]` : bind;
  const url = `http://${shown}:${port}/`;

  return {
    url,
    loginUrl: `${url}?token=${token}`,
    port,
    token,
    async close() {
      unsubscribe();
      for (const stream of analysisStreams) stream.close();
      for (const res of streams) res.end();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

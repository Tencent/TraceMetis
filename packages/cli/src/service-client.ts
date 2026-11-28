import { randomUUID } from 'node:crypto';
import {
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { gzip } from 'node:zlib';
import {
  type AgentFormat,
  type AgentSetting,
  type AnalysisLog,
  type AnalysisProfile,
  type DeletedAnalysis,
  type ProfileList,
  type ServiceAnalysis,
  type ServiceControl,
  type ServiceFileList,
  type ServiceInfo,
  type ServiceStatus,
  type SubmitRequest,
} from '@tracemetis/web';
import {
  SERVICE_BINDING,
  alive,
  analysisPaths,
  type ServiceBindingFile,
} from './analysis-files.js';
import {
  STAGES,
  normalizeServiceUrl,
  readConfig,
  type ApiKeySetting,
  type UserConfig,
} from './config.js';
import { writeJson } from './goal-run.js';
import type { CliOutput } from './index.js';
import { localService } from './service-file.js';
import { defaultWorkDirectory } from './trajectory.js';

const compress = promisify(gzip);

/** The API address of an analysis service and the token it takes. */
export interface ServiceTarget {
  readonly url: string;
  readonly token?: string;
}

/** A failed request; `status` is 0 when the service did not answer. */
export class ServiceRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ServiceRequestError';
  }
}

/** Worth asking again: the service did not answer, or failed on its side. */
const transient = (error: unknown) =>
  error instanceof ServiceRequestError && (error.status === 0 || error.status >= 500);

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** Two API addresses reach the same service; loopback names count as one. */
export function sameService(a: string, b: string): boolean {
  const x = URL.parse(a),
    y = URL.parse(b);
  if (!x || !y) return false;
  const host = (u: URL) => (loopbackHosts.has(u.hostname) ? 'loopback' : u.hostname);
  const path = (u: URL) => u.pathname.replace(/\/+$/, '');
  return (
    x.protocol === y.protocol && host(x) === host(y) && x.port === y.port && path(x) === path(y)
  );
}

function secretOf(token: ApiKeySetting | undefined): string | undefined {
  if (token === undefined) return undefined;
  if (typeof token === 'string') return token;
  const value = process.env[token.env];
  if (!value) throw new Error(`The environment variable ${token.env} is not set`);
  return value;
}

/**
 * Where to reach the analysis service: `url`, else the address in the settings. The token is
 * `token`, else the saved one when the address is the saved one, else that of a service of this
 * computer that listens there.
 */
export async function serviceTarget(
  config: UserConfig,
  workDirectory: string,
  url?: string,
  token?: string,
): Promise<ServiceTarget> {
  const address = url ?? config.service?.url;
  if (!address)
    throw new Error(
      'No analysis service is set. Run "tracemetis config service.url <address>", or choose one in the web app’s Settings.',
    );
  const target = normalizeServiceUrl(address);
  let secret =
    token ??
    (config.service?.url && sameService(config.service.url, target)
      ? secretOf(config.service.token)
      : undefined);
  if (!secret) {
    const local = await localService(workDirectory);
    if (local && sameService(local.url, target)) secret = local.token;
  }
  return { url: target, ...(secret ? { token: secret } : {}) };
}

/** Talks to an analysis service's API. */
export class ServiceClient {
  constructor(
    readonly target: ServiceTarget,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  get url(): string {
    return this.target.url;
  }

  /** The control panel's address, without credentials. */
  get panel(): string {
    return new URL('/', this.target.url).href;
  }

  private async send(
    method: string,
    path: string,
    init: {
      readonly body?: Uint8Array | string;
      readonly headers?: Record<string, string>;
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    } = {},
  ): Promise<Response> {
    const signals = [AbortSignal.timeout(init.timeoutMs ?? 30_000)];
    if (init.signal) signals.push(init.signal);
    let response: Response;
    try {
      response = await this.fetcher(this.target.url + path, {
        method,
        headers: {
          ...(this.target.token ? { authorization: `Bearer ${this.target.token}` } : {}),
          ...init.headers,
        },
        ...(init.body !== undefined ? { body: init.body as BodyInit } : {}),
        signal: AbortSignal.any(signals),
      });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      const reason =
        (error as Error).name === 'TimeoutError'
          ? 'did not answer in time'
          : 'could not be reached';
      throw new ServiceRequestError(`The analysis service at ${this.target.url} ${reason}`, 0);
    }
    if (response.ok) return response;
    const text = await response.text().catch(() => '');
    let message: string | undefined;
    try {
      message = (JSON.parse(text) as { error?: { message?: string } }).error?.message;
    } catch {
      message = undefined;
    }
    if (response.status === 401)
      message = this.target.token
        ? 'The analysis service refused the access token'
        : 'The analysis service needs its access token; set service.token, or use the web app’s Settings';
    throw new ServiceRequestError(
      message ?? `The analysis service answered HTTP ${response.status}`,
      response.status,
    );
  }

  private async json<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await this.send(method, path, {
      ...(body !== undefined
        ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }
        : {}),
      ...(signal ? { signal } : {}),
    });
    return (await response.json()) as T;
  }

  info(signal?: AbortSignal): Promise<ServiceInfo> {
    return this.json('GET', '', undefined, signal);
  }

  status(): Promise<ServiceStatus> {
    return this.json('GET', '/service');
  }

  profiles(signal?: AbortSignal): Promise<ProfileList> {
    return this.json('GET', '/profiles', undefined, signal);
  }

  saveProfile(name: string, profile: AnalysisProfile): Promise<ProfileList> {
    return this.json('PUT', `/profiles/${encodeURIComponent(name)}`, profile);
  }

  deleteProfile(name: string): Promise<ProfileList> {
    return this.json('DELETE', `/profiles/${encodeURIComponent(name)}`);
  }

  setDefaultProfile(name: string): Promise<ProfileList> {
    return this.json('POST', `/profiles/${encodeURIComponent(name)}/default`);
  }

  private async log(file: string): Promise<Uint8Array> {
    return compress(await readFile(file));
  }

  /** Uploads a session log, compressed, and starts its analysis there. */
  async submit(
    file: string,
    request: SubmitRequest,
    signal?: AbortSignal,
  ): Promise<ServiceAnalysis> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(request))
      if (value !== undefined) query.set(key, String(value));
    const response = await this.send('POST', `/analyses?${query}`, {
      body: await this.log(file),
      headers: { 'content-type': 'application/x-ndjson', 'content-encoding': 'gzip' },
      timeoutMs: 10 * 60_000,
      ...(signal ? { signal } : {}),
    });
    return (await response.json()) as ServiceAnalysis;
  }

  async replaceSource(id: string, file: string, signal?: AbortSignal): Promise<ServiceAnalysis> {
    const response = await this.send('PUT', `/analyses/${encodeURIComponent(id)}/source`, {
      body: await this.log(file),
      headers: { 'content-type': 'application/x-ndjson', 'content-encoding': 'gzip' },
      timeoutMs: 10 * 60_000,
      ...(signal ? { signal } : {}),
    });
    return (await response.json()) as ServiceAnalysis;
  }

  analysis(id: string, signal?: AbortSignal): Promise<ServiceAnalysis> {
    return this.json('GET', `/analyses/${encodeURIComponent(id)}`, undefined, signal);
  }

  control(id: string, action: ServiceControl): Promise<ServiceAnalysis> {
    return this.json('POST', `/analyses/${encodeURIComponent(id)}/${action}`);
  }

  details(id: string, targets: 'all' | readonly string[]): Promise<ServiceAnalysis> {
    return this.json('POST', `/analyses/${encodeURIComponent(id)}/details`, { targets });
  }

  remove(id: string): Promise<DeletedAnalysis> {
    return this.json('DELETE', `/analyses/${encodeURIComponent(id)}`);
  }

  analysisLog(id: string, after: number, signal?: AbortSignal): Promise<AnalysisLog> {
    return this.json(
      'GET',
      `/analyses/${encodeURIComponent(id)}/log?after=${after}`,
      undefined,
      signal,
    );
  }

  files(id: string, signal?: AbortSignal): Promise<ServiceFileList> {
    return this.json('GET', `/analyses/${encodeURIComponent(id)}/files`, undefined, signal);
  }

  async download(
    id: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; mtimeMs: number }> {
    const response = await this.send(
      'GET',
      `/analyses/${encodeURIComponent(id)}/files/${path.split('/').map(encodeURIComponent).join('/')}`,
      { timeoutMs: 5 * 60_000, ...(signal ? { signal } : {}) },
    );
    const mtimeMs = Number(response.headers.get('x-tracemetis-mtime'));
    return {
      bytes: new Uint8Array(await response.arrayBuffer()),
      mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : Date.now(),
    };
  }
}

/* Copying an analysis directory from the service */

/** Kept by this computer: the service never writes them, and copying never removes them. */
const OWN_FILES = new Set([SERVICE_BINDING, '.running']);
const temporaryFile = (name: string) => name.endsWith('.tmp') || name.startsWith('.tmp-');
const validPath = (path: string) =>
  !!path &&
  !path.startsWith('/') &&
  !path.includes('\\') &&
  !path.includes('\0') &&
  path.split('/').every((part) => part && part !== '.' && part !== '..');

async function localFiles(
  directory: string,
): Promise<Map<string, { size: number; mtimeMs: number }>> {
  const found = new Map<string, { size: number; mtimeMs: number }>();
  const walk = async (folder: string, prefix: string) => {
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      if (temporaryFile(entry.name)) continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) await walk(path, prefix + entry.name + '/');
      else if (entry.isFile() && !OWN_FILES.has(prefix + entry.name)) {
        const info = await stat(path).catch(() => undefined);
        if (info) found.set(prefix + entry.name, { size: info.size, mtimeMs: info.mtimeMs });
      }
    }
  };
  await walk(directory, '');
  return found;
}

/** Removes the folders under `directory` that hold nothing any more. */
async function pruneFolders(directory: string, folder = directory): Promise<boolean> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  let empty = true;
  for (const entry of entries) {
    if (entry.isDirectory() && (await pruneFolders(directory, join(folder, entry.name)))) continue;
    empty = false;
  }
  if (empty && folder !== directory) await rmdir(folder).catch(() => {});
  return empty;
}

/**
 * Brings `directory` up to the analysis `id` of the service: files that changed are written, by
 * rename and with the service's change times, oldest change first, so a reader never sees a
 * record before the files it points to; files the service no longer has are removed. Returns
 * how many files changed, and how many changed again while they were copied, which the next
 * call copies.
 */
export async function mirrorAnalysis(
  client: ServiceClient,
  id: string,
  directory: string,
  signal?: AbortSignal,
): Promise<{ changed: number; pending: number }> {
  let changed = 0;
  // A file written again while it was copied is copied on a new list, with what it names.
  for (let pass = 0; ; pass++) {
    const round = await mirrorOnce(client, id, directory, signal);
    changed += round.changed;
    if (!round.pending || pass === 4) return { changed, pending: round.pending };
  }
}

async function mirrorOnce(
  client: ServiceClient,
  id: string,
  directory: string,
  signal?: AbortSignal,
): Promise<{ changed: number; pending: number }> {
  const { files } = await client.files(id, signal);
  const wanted = files
    .filter((f) => validPath(f.path) && !OWN_FILES.has(f.path) && !temporaryFile(f.path))
    .sort((a, b) => a.mtimeMs - b.mtimeMs);
  const have = await localFiles(directory);
  let changed = 0;
  let pending = 0;
  for (const file of wanted) {
    const local = have.get(file.path);
    if (local && local.size === file.size && Math.abs(local.mtimeMs - file.mtimeMs) < 2) continue;
    const { bytes, mtimeMs } = await client.download(id, file.path, signal);
    // Written again since the list: it may name files the list lacks, so it waits for the next.
    if (Math.abs(mtimeMs - file.mtimeMs) >= 2) {
      pending++;
      continue;
    }
    const target = join(directory, ...file.path.split('/'));
    await mkdir(dirname(target), { recursive: true });
    const temporary = `${target}.${randomUUID()}.tmp`;
    await writeFile(temporary, bytes);
    await utimes(temporary, mtimeMs / 1000, mtimeMs / 1000);
    await rename(temporary, target);
    changed++;
  }
  const kept = new Set(wanted.map((f) => f.path));
  for (const path of have.keys())
    if (!kept.has(path)) {
      await rm(join(directory, ...path.split('/')), { force: true });
      changed++;
    }
  if (changed) await pruneFolders(directory);
  return { changed, pending };
}

export async function readBinding(directory: string): Promise<ServiceBindingFile | undefined> {
  return readFile(join(directory, SERVICE_BINDING), 'utf8').then(
    (text) => {
      const binding = JSON.parse(text) as ServiceBindingFile;
      return typeof binding.url === 'string' ? binding : undefined;
    },
    () => undefined,
  );
}

export const writeBinding = (directory: string, binding: ServiceBindingFile) =>
  writeJson(join(directory, SERVICE_BINDING), binding);

/**
 * Holds the analysis lock while the service's files are copied, so other TraceMetis processes
 * see the analysis running. A lock its process left behind is taken over.
 */
async function lock(directory: string): Promise<() => Promise<void>> {
  const path = analysisPaths(directory).lock;
  for (let attempt = 0; ; attempt++) {
    try {
      const handle = await open(path, 'wx', 0o600);
      try {
        await handle.writeFile(
          JSON.stringify({ pid: process.pid, started: new Date().toISOString() }),
        );
      } finally {
        await handle.close();
      }
      return () => unlink(path).catch(() => {});
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt) throw error;
      const held = await readFile(path, 'utf8').then(
        (text) => (JSON.parse(text) as { pid?: number }).pid,
        () => undefined,
      );
      if (alive(held))
        throw new Error(`Analysis is locked by process ${String(held)}: ${path}`, { cause: error });
      await unlink(path).catch(() => {});
    }
  }
}

export type RemoteStep = 'start' | 'resume' | 'details' | 'attach';

export interface RemoteRun {
  readonly client: ServiceClient;
  /** The analysis directory on this computer, which receives the service's files. */
  readonly directory: string;
  /** The session log on this computer. */
  readonly source: string;
  readonly format: AgentFormat;
  /**
   * `start` uploads the log, unless it was uploaded already; `resume` continues a stopped or
   * failed analysis, and a complete one with what its log gained; `details` writes detail cards;
   * `attach` only follows what runs there.
   */
  readonly step: RemoteStep;
  readonly targets?: 'all' | readonly string[];
  readonly submit?: Omit<SubmitRequest, 'format'>;
  readonly pollMs?: number;
  /** How long the service may stay unreachable before the run gives up; it may go on there. */
  readonly patienceMs?: number;
  /** Stopping then leaves the analysis running on the service, as when the app shuts down. */
  readonly detached?: () => boolean;
  /** Runs once the manifest is here; what it returns runs when the run ends. */
  readonly announce?: () => Promise<(() => Promise<void>) | undefined>;
}

const TERMINAL = new Set(['complete', 'failed', 'cancelled', 'stopped']);
const RUNNING = new Set(['queued', 'running', 'watching']);
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Runs one step of an analysis on the analysis service and copies its files here until it ends,
 * relaying its log to `output`. Returns 0 when it completes, 130 when it was stopped and 1 when
 * it failed, with the error on a `TraceMetis: ` line as a local run reports it.
 */
export async function runRemote(
  run: RemoteRun,
  output: CliOutput,
  signal: AbortSignal,
): Promise<number> {
  const { client, directory } = run;
  await mkdir(directory, { recursive: true });
  const release = await lock(directory);
  let close: (() => Promise<void>) | undefined;
  try {
    let binding: ServiceBindingFile = (await readBinding(directory)) ?? {
      url: client.url,
      ...(run.submit?.profile ? { profile: run.submit.profile } : {}),
    };
    let remote: ServiceAnalysis | undefined;
    if (binding.id)
      remote = await client.analysis(binding.id, signal).catch((error: unknown) => {
        if (error instanceof ServiceRequestError && error.status === 404) return undefined;
        throw error;
      });
    const uploaded = async () => {
      const info = await stat(run.source);
      return { size: info.size, mtimeMs: info.mtimeMs };
    };
    let logAt = 0;
    if (!remote) {
      if (run.step === 'attach')
        throw new Error('The analysis is no longer on the analysis service; start it again');
      if (binding.id)
        output.stderr(
          'The analysis service no longer has this analysis; uploading the log again.\n',
        );
      const size = (await stat(run.source)).size;
      output.stderr(`Uploading the log (${Math.ceil(size / 1024)} KB) to ${client.url}…\n`);
      const stamp = await uploaded();
      remote = await client.submit(run.source, { ...run.submit, format: run.format }, signal);
      binding = {
        ...binding,
        id: remote.id,
        uploaded: stamp,
        ...(remote.profile ? { profile: remote.profile } : {}),
      };
      await writeBinding(directory, binding);
      output.stderr(
        `The analysis service runs it as ${remote.id} with profile ${remote.profile ?? 'default'}.\n`,
      );
    } else {
      logAt = (await client.analysisLog(remote.id, 0, signal)).next;
      if (run.step === 'details') {
        remote = await client.details(remote.id, run.targets ?? 'all');
      } else if (run.step === 'resume' && TERMINAL.has(remote.state)) {
        const stamp = await uploaded();
        const grew =
          stamp.size !== binding.uploaded?.size || stamp.mtimeMs !== binding.uploaded?.mtimeMs;
        if (grew) {
          output.stderr('Sending the log as it is now to the analysis service…\n');
          remote = await client.replaceSource(remote.id, run.source, signal);
          binding = { ...binding, uploaded: stamp };
          await writeBinding(directory, binding);
        }
        if (remote.state !== 'complete' || grew) remote = await client.control(remote.id, 'resume');
      } else if (RUNNING.has(remote.state))
        output.stderr('Following the analysis on the service.\n');
    }
    const id = remote.id;
    let cancelled = false;
    let cancelledAt = 0;
    let waiting = false;
    let lostSince: number | undefined;
    const patience = run.patienceMs ?? 120_000;
    const relay = async () => {
      const log = await client.analysisLog(id, logAt);
      for (const line of log.lines) output.stderr(line + '\n');
      logAt = log.next;
    };
    for (;;) {
      if (signal.aborted && !cancelled) {
        if (run.detached?.()) return 130;
        cancelled = true;
        cancelledAt = Date.now();
        await client.control(id, 'cancel').catch(() => undefined);
      }
      let settled = false;
      try {
        remote = await client.analysis(id);
        settled = (await mirrorAnalysis(client, id, directory)).pending === 0;
        await relay();
        lostSince = undefined;
      } catch (error) {
        if (!transient(error)) throw error;
        lostSince ??= Date.now();
        if (Date.now() - lostSince > patience)
          throw new Error(
            `Lost the analysis service: ${describe(error)}. The analysis may go on there; Resume follows it again.`,
            { cause: error },
          );
      }
      if (
        !close &&
        run.announce &&
        (await stat(analysisPaths(directory).manifest).catch(() => undefined))
      )
        close = await run.announce();
      if (remote.state === 'queued' && !waiting) {
        waiting = true;
        output.stderr('Waiting for the analysis service to start it…\n');
      }
      if (TERMINAL.has(remote.state) && settled) break;
      if (cancelled && (lostSince !== undefined || Date.now() - cancelledAt > 60_000)) return 130;
      await new Promise<void>((done) => {
        const timer = setTimeout(done, run.pollMs ?? 1000);
        signal.addEventListener('abort', () => (clearTimeout(timer), done()), { once: true });
      });
    }
    if (remote.state === 'complete') return 0;
    if (remote.state === 'failed') {
      output.stderr(
        'TraceMetis: ' + (remote.error ?? 'The analysis failed on the analysis service') + '\n',
      );
      return 1;
    }
    if (!cancelled) output.stderr('The analysis was stopped on the analysis service.\n');
    return 130;
  } finally {
    await release();
    await close?.().catch(() => {});
  }
}

/* tracemetis analyze --service */

export interface ServiceAnalysisStart {
  readonly format: AgentFormat;
  readonly file: string;
  readonly out: string;
  readonly resume: boolean;
  readonly detailsOnly: boolean;
  readonly details: readonly string[];
  readonly noDetails: boolean;
  readonly language?: 'en' | 'zh';
  readonly profile?: string;
  readonly announce?: (directory: string) => Promise<(() => Promise<void>) | undefined>;
}

/** `tracemetis analyze` on the analysis service: the directory receives the service's files. */
export async function runServiceAnalysis(
  start: ServiceAnalysisStart,
  config: UserConfig,
  output: CliOutput,
  signal: AbortSignal,
): Promise<number> {
  const directory = resolve(start.out);
  const binding = await readBinding(directory);
  if (start.resume && !binding)
    throw new Error(
      'This analysis did not run on the analysis service; resume it without --service',
    );
  if (!start.resume) {
    await mkdir(dirname(directory), { recursive: true });
    await mkdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST')
        throw new Error(
          `${directory} exists already; resume it with --resume, or choose another --out`,
        );
      throw error;
    });
  }
  const asked = start.details;
  if (!start.detailsOnly && asked.some((id) => id !== 'all'))
    throw new Error(
      'On the analysis service, --details takes only all when an analysis starts; ask for some cards with --resume --details-only once the tree is finished',
    );
  const target = await serviceTarget(config, defaultWorkDirectory(), binding?.url);
  const client = new ServiceClient(target);
  const profile = start.profile ?? binding?.profile ?? config.service?.profile;
  if (!binding) await writeBinding(directory, { url: target.url, ...(profile ? { profile } : {}) });
  return runRemote(
    {
      client,
      directory,
      source: resolve(start.file),
      format: start.format,
      step: start.detailsOnly ? 'details' : start.resume ? 'resume' : 'start',
      ...(start.detailsOnly
        ? { targets: asked.length && !asked.includes('all') ? [...new Set(asked)] : 'all' }
        : {}),
      submit: {
        ...(profile ? { profile } : {}),
        ...(start.language ? { language: start.language } : {}),
        ...(start.noDetails ? { details: false } : asked.includes('all') ? { details: true } : {}),
      },
      ...(start.announce ? { announce: () => start.announce!(directory) } : {}),
    },
    output,
    signal,
  );
}

/* tracemetis service */

const usage = `Usage: tracemetis service status [--json]
       tracemetis service profiles [list] [--json]
       tracemetis service profiles show <name> [--json]
       tracemetis service profiles set <name> [--agent <agent>] [--provider <name>] [--model <model>]
         [--effort low|medium|high] [--<stage>-agent|provider|model|effort <value>]
         [--language en|zh] [--details all|none] [--description <text>] [--rename <new name>]
       tracemetis service profiles delete <name>
       tracemetis service profiles default <name>
Options: --url <address>   another service than the one in the settings (service.url)

Talks to an analysis service ("tracemetis serve"): status shows its state and analyses,
profiles lists the analysis profiles it offers. set adds a profile or changes the given fields
of one; an empty value ("") clears a field. <stage> is label, organize, name or present.
Choose the profile new analyses propose with "tracemetis config service.profile <name>", and
send analyses there by default with "tracemetis config service.default true".
`;

const agentKeys = ['agent', 'provider', 'model', 'effort'] as const;
const fieldOf = {
  agent: 'client',
  provider: 'provider',
  model: 'model',
  effort: 'effort',
} as const;

function settingText(setting: AgentSetting | undefined): string {
  if (!setting || !Object.keys(setting).length) return 'saved settings';
  return [
    setting.client,
    setting.provider && `via ${setting.provider}`,
    setting.model,
    setting.effort && `(${setting.effort})`,
  ]
    .filter(Boolean)
    .join(' ');
}

function profileTable(list: ProfileList): string {
  const rows = list.profiles.map((p) => [
    (p.name === list.default ? '* ' : '  ') + p.name,
    settingText(p.agent) +
      (p.stages && Object.keys(p.stages).length
        ? ` + ${Object.keys(p.stages).length} stage${Object.keys(p.stages).length > 1 ? 's' : ''}`
        : ''),
    [p.language, p.details === 'all' ? 'all cards' : undefined].filter(Boolean).join(', '),
    p.description ?? '',
  ]);
  const header = ['  Name', 'Agent and model', 'Output', 'Description'];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  return [header, ...rows]
    .map((row) =>
      row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join('  '),
    )
    .join('\n');
}

export async function runServiceCommand(
  args: readonly string[],
  output: CliOutput,
): Promise<number> {
  const stageOptions = Object.fromEntries(
    STAGES.flatMap((stage) =>
      agentKeys.map((key) => [`${stage}-${key}`, { type: 'string' as const }]),
    ),
  );
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        url: { type: 'string' },
        json: { type: 'boolean' },
        agent: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        language: { type: 'string' },
        details: { type: 'string' },
        description: { type: 'string' },
        rename: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
        ...stageOptions,
      },
    });
  } catch {
    output.stderr(usage);
    return 2;
  }
  const v = parsed.values as Record<string, string | boolean | undefined>;
  const [command, action = 'list', name, ...extra] = parsed.positionals;
  if (v.help) {
    output.stdout(usage);
    return 0;
  }
  const actions = ['list', 'show', 'set', 'delete', 'default'];
  const named = ['show', 'set', 'delete', 'default'].includes(action);
  if (
    !command ||
    extra.length ||
    (command === 'status' && parsed.positionals.length > 1) ||
    (command === 'profiles' && (!actions.includes(action) || named !== !!name)) ||
    !['status', 'profiles'].includes(command)
  ) {
    output.stderr(usage);
    return 2;
  }
  try {
    const config = await readConfig();
    const client = new ServiceClient(
      await serviceTarget(config, defaultWorkDirectory(), v.url as string | undefined),
    );
    const print = (value: unknown, text: () => string) =>
      output.stdout((v.json ? JSON.stringify(value, null, 2) : text()) + '\n');
    if (command === 'status') {
      const status = await client.status();
      const counts = Object.entries(status.analyses)
        .map(([state, n]) => `${n} ${state}`)
        .join(', ');
      print(
        status,
        () =>
          `TraceMetis ${status.version} at ${status.url}: ${status.state}\n` +
          `Started ${status.startedAt}; ${status.concurrency} analyses at once; default profile ${status.defaultProfile}\n` +
          `Analyses: ${counts || 'none yet'}\nControl panel: ${client.panel}`,
      );
      return 0;
    }
    if (action === 'list') {
      const list = await client.profiles();
      print(list, () => profileTable(list) + '\n\n* marks the profile of analyses that name none.');
      return 0;
    }
    if (action === 'show') {
      const profile = (await client.profiles()).profiles.find((p) => p.name === name);
      if (!profile) throw new Error('Unknown profile ' + name!);
      output.stdout(JSON.stringify(profile, null, 2) + '\n');
      return 0;
    }
    if (action === 'delete') {
      await client.deleteProfile(name!);
      output.stdout(`Deleted profile ${name!}.\n`);
      return 0;
    }
    if (action === 'default') {
      await client.setDefaultProfile(name!);
      output.stdout(`Analyses that name no profile now use ${name!}.\n`);
      return 0;
    }
    const existing = (await client.profiles()).profiles.find((p) => p.name === name);
    const edit = (base: AgentSetting | undefined, prefix: string): AgentSetting => {
      const next: Record<string, string> = { ...base };
      for (const key of agentKeys) {
        const value = v[prefix + key];
        if (typeof value !== 'string') continue;
        if (value.trim()) next[fieldOf[key]] = value.trim();
        else delete next[fieldOf[key]];
      }
      return next;
    };
    const stages = Object.fromEntries(
      STAGES.flatMap((stage) => {
        const setting = edit(existing?.stages?.[stage], stage + '-');
        return Object.keys(setting).length ? [[stage, setting]] : [];
      }),
    );
    const text = (key: 'language' | 'details' | 'description', before: string | undefined) => {
      const value = v[key];
      return typeof value === 'string' ? value.trim() || undefined : before;
    };
    const language = text('language', existing?.language);
    const details = text('details', existing?.details);
    const description = text('description', existing?.description);
    const profile = {
      name: (v.rename as string | undefined) || name!,
      ...(description ? { description } : {}),
      agent: edit(existing?.agent, ''),
      ...(Object.keys(stages).length ? { stages } : {}),
      ...(language ? { language } : {}),
      ...(details ? { details } : {}),
    } as AnalysisProfile;
    const list = await client.saveProfile(name!, profile);
    output.stdout(
      `${existing ? 'Changed' : 'Added'} profile ${profile.name}.\n\n${profileTable(list)}\n`,
    );
    return 0;
  } catch (error) {
    output.stderr('TraceMetis: ' + describe(error) + '\n');
    return 1;
  }
}

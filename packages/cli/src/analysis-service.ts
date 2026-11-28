import { createWriteStream } from 'node:fs';
import { appendFile, mkdir, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import {
  AGENT_FORMATS,
  AGENT_NAMES,
  DEFAULT_MAX_UPLOAD_BYTES,
  HostError,
  SERVICE_API_VERSION,
  SERVICE_DEFAULT_PORT,
  startAnalysisService,
  type AgentSetting,
  type AnalysisProfile,
  type AnalysisServiceHost,
  type AnalysisState,
  type AnalysisSummary,
  type DeletedAnalysis,
  type DetailRequest,
  type ProfileList,
  type ProfileOptions,
  type ServiceAnalysis,
  type ServiceControl,
  type ServiceFile,
  type ServiceInfo,
  type ServiceLogLevel,
  type ServiceLogLine,
  type ServiceLogs,
  type ServiceResult,
  type ServiceRunState,
  type ServiceStatus,
  type SubmitRequest,
} from '@tracemetis/web';
import {
  CONFIG_NAME,
  DETAILS,
  LANGUAGES,
  STAGES,
  concurrencyOf,
  defaultConfigPath,
  emptyConfig,
  readConfig,
  setConfigValue,
  type DetailsSetting,
  type Language,
} from './config.js';
import { configView } from './config-editor.js';
import { writeJson } from './goal-run.js';
import type { CliOutput } from './index.js';
import { detectFormat } from './library.js';
import { openBrowser, savedToken } from './service.js';
import {
  analysisServiceDirectory,
  readService,
  removeService,
  writeService,
} from './service-file.js';
import { defaultWorkDirectory } from './trajectory.js';
import { Workbench, checkAgentChoices, type AnalysisRunner } from './workbench.js';

export interface AnalysisServiceOptions {
  /** The service's own directory, `<work>/analysis-service` by default. */
  readonly workDirectory: string;
  readonly configPath: string;
  readonly version: string;
  /** Start paused: take no work until the control panel starts it. */
  readonly paused?: boolean;
  readonly runAnalysis?: AnalysisRunner;
  readonly pollMs?: number;
}

/** What the service keeps about an upload beside the analysis it started. */
interface Submission {
  readonly profile: string;
  readonly upload: string;
  readonly sourceBytes: number;
  readonly submittedAt: string;
}

const LOG_LINES = 1000;
const AGENT_FIELDS = ['client', 'provider', 'model', 'effort'] as const;
const DEFAULT_PROFILES: ProfileList = {
  default: 'default',
  profiles: [
    {
      name: 'default',
      description: 'The agents and models saved in the settings of this computer',
      agent: {},
    },
  ],
};
const LANGUAGE_OPTIONS = [
  { id: 'en', label: 'English' },
  { id: 'zh', label: '中文' },
];

function object(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HostError(`${what} must be an object`);
  return value as Record<string, unknown>;
}

/** An agent setting whose fields pass the checks of `tracemetis config set`. */
function settingOf(value: unknown, where: string): AgentSetting {
  const input = object(value ?? {}, where);
  const scratch = emptyConfig();
  const setting: Record<string, string> = {};
  for (const [field, v] of Object.entries(input)) {
    if (!AGENT_FIELDS.some((f) => f === field))
      throw new HostError(`${where}: unknown field ${field}`);
    if (v === undefined || v === null || v === '') continue;
    try {
      setConfigValue(scratch, 'agent.' + field, v);
    } catch (error) {
      const message = (error as Error).message;
      throw new HostError(
        message.startsWith('agent.')
          ? where + message.slice('agent'.length)
          : `${where}.${field}: ${message}`,
      );
    }
    setting[field] = (v as string).trim();
  }
  return setting;
}

/** A profile as saved: known fields only, each checked; providers are not looked up here. */
export function profileOf(value: unknown): AnalysisProfile {
  const input = object(value, 'A profile');
  const { name, description, agent, stages, language, details } = input;
  if (typeof name !== 'string' || !CONFIG_NAME.test(name))
    throw new HostError(
      'Profile names start with a letter and use letters, digits, - or _, up to 64 characters',
    );
  if (
    description !== undefined &&
    (typeof description !== 'string' || description.length > 300 || /[\r\n\0]/u.test(description))
  )
    throw new HostError('description must be one line of at most 300 characters');
  const stageSettings: Record<string, AgentSetting> = {};
  for (const [stage, setting] of Object.entries(object(stages ?? {}, 'stages'))) {
    if (!STAGES.some((s) => s === stage)) throw new HostError('Unknown stage ' + stage);
    const parsed = settingOf(setting, 'stages.' + stage);
    if (Object.keys(parsed).length) stageSettings[stage] = parsed;
  }
  if (language !== undefined && !LANGUAGES.some((l) => l === language))
    throw new HostError('language must be ' + LANGUAGES.join(' or '));
  if (details !== undefined && !DETAILS.some((d) => d === details))
    throw new HostError('details must be ' + DETAILS.join(' or '));
  return {
    name,
    ...(typeof description === 'string' && description.trim()
      ? { description: description.trim() }
      : {}),
    agent: settingOf(agent, 'agent'),
    ...(Object.keys(stageSettings).length ? { stages: stageSettings } : {}),
    ...(language ? { language: language as Language } : {}),
    ...(details ? { details: details as DetailsSetting } : {}),
  };
}

const choicesOf = (profile: AnalysisProfile) => ({
  agent: profile.agent,
  stages: profile.stages ?? {},
});

const sizeText = (n: number) =>
  n < 1024 * 1024
    ? `${Math.max(1, Math.round(n / 1024))} KB`
    : `${(n / 1024 / 1024).toFixed(1)} MB`;

/** Writes an upload to `path`, returning its size. */
async function store(path: string, log: AsyncIterable<Uint8Array>): Promise<number> {
  let size = 0;
  const counted = async function* () {
    for await (const chunk of log) {
      size += chunk.length;
      yield chunk;
    }
  };
  try {
    await pipeline(Readable.from(counted()), createWriteStream(path, { mode: 0o600 }));
  } catch (error) {
    await rm(path, { force: true });
    throw error;
  }
  return size;
}

/**
 * Files of an analysis directory, without its lock and the temporary files of its writers. A
 * folder's files are read before its subfolders: records such as `goals/batches.json` sit above
 * the batch folders they name, so a record in the list never names a file the list lacks.
 */
async function listFiles(directory: string): Promise<ServiceFile[]> {
  const files: ServiceFile[] = [];
  const walk = async (folder: string, prefix: string) => {
    const entries = (await readdir(folder, { withFileTypes: true }).catch(() => [])).filter(
      ({ name }) => name !== '.running' && !name.startsWith('.tmp-') && !name.endsWith('.tmp'),
    );
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const info = await stat(join(folder, entry.name)).catch(() => undefined);
      if (info) files.push({ path: prefix + entry.name, size: info.size, mtimeMs: info.mtimeMs });
    }
    for (const entry of entries)
      if (entry.isDirectory()) await walk(join(folder, entry.name), prefix + entry.name + '/');
  };
  await walk(directory, '');
  return files;
}

/**
 * The analysis service: takes session logs over HTTP, analyzes them with named profiles on this
 * computer's agents, and serves their progress, results and files. One instance per process.
 */
export class AnalysisService implements AnalysisServiceHost {
  private readonly startedAt = new Date().toISOString();
  private runState: ServiceRunState;
  private pausedAt: string | undefined;
  private readonly lines: ServiceLogLine[] = [];
  private seq = 0;
  private written: Promise<void> = Promise.resolve();
  private submissions: Record<string, Submission> = {};
  /** Saves of profiles and submissions run one after another. */
  private saving: Promise<unknown> = Promise.resolve();
  private readonly states = new Map<string, AnalysisState>();
  private unsubscribe: (() => void) | undefined;

  private constructor(
    private readonly setup: AnalysisServiceOptions,
    private readonly workbench: Workbench,
  ) {
    this.runState = setup.paused ? 'paused' : 'running';
    if (setup.paused) this.pausedAt = this.startedAt;
  }

  private get profilesPath() {
    return join(this.setup.workDirectory, 'profiles.json');
  }

  private get submissionsPath() {
    return join(this.setup.workDirectory, 'submissions.json');
  }

  private get uploads() {
    return join(this.setup.workDirectory, 'uploads');
  }

  static async open(options: AnalysisServiceOptions): Promise<AnalysisService> {
    await mkdir(options.workDirectory, { recursive: true, mode: 0o700 });
    const workbench = await Workbench.open({
      workDirectory: options.workDirectory,
      configPath: options.configPath,
      version: options.version,
      mode: 'api',
      ...(options.runAnalysis ? { runAnalysis: options.runAnalysis } : {}),
      ...(options.pollMs ? { pollMs: options.pollMs } : {}),
    });
    const service = new AnalysisService(options, workbench);
    workbench.hold(!!options.paused);
    service.submissions = await readFile(service.submissionsPath, 'utf8').then(
      (text) => JSON.parse(text) as Record<string, Submission>,
      () => ({}),
    );
    for (const summary of await workbench.analyses()) service.states.set(summary.id, summary.state);
    service.unsubscribe = workbench.subscribe((event) => {
      if (event.type === 'analyses') service.transitions(event.analyses);
    });
    return service;
  }

  async close(): Promise<void> {
    this.unsubscribe?.();
    await this.workbench.close();
    await this.written;
  }

  /* Log */

  note(level: ServiceLogLevel, text: string): void {
    const line: ServiceLogLine = { seq: ++this.seq, at: new Date().toISOString(), level, text };
    this.lines.push(line);
    if (this.lines.length > LOG_LINES) this.lines.splice(0, this.lines.length - LOG_LINES);
    const path = join(this.setup.workDirectory, 'service.log');
    this.written = this.written
      .then(() => appendFile(path, `${line.at} ${level.toUpperCase()} ${text}\n`, { mode: 0o600 }))
      .catch(() => {});
  }

  async logs(after: number): Promise<ServiceLogs> {
    const lines = this.lines.filter((line) => line.seq > after);
    return { lines, next: lines.at(-1)?.seq ?? Math.max(after, this.seq) };
  }

  /** Writes a line for each analysis whose state changed. */
  private transitions(analyses: readonly AnalysisSummary[]) {
    for (const a of analyses) {
      const before = this.states.get(a.id);
      if (before === a.state) continue;
      this.states.set(a.id, a.state);
      const name = `“${a.title ?? a.id}” (${a.id})`;
      if (a.state === 'running' && before !== 'running') this.note('info', `Analyzing ${name}`);
      else if (a.state === 'queued') this.note('info', `Queued ${name}`);
      else if (a.state === 'complete')
        this.note('info', `Finished ${name}: ${a.goals} goals over ${a.analyzedActions} actions`);
      else if (a.state === 'failed')
        this.note('error', `Failed ${name}${a.error ? ': ' + a.error : ''}`);
      else if (a.state === 'cancelled' || a.state === 'stopped')
        this.note('warn', `Stopped ${name}`);
    }
  }

  /* State */

  async info(): Promise<ServiceInfo> {
    const profiles = await this.profiles();
    return {
      service: 'tracemetis',
      api: SERVICE_API_VERSION,
      version: this.setup.version,
      state: this.runState,
      defaultProfile: profiles.default,
      profiles: profiles.profiles.length,
      formats: AGENT_FORMATS,
    };
  }

  async status(): Promise<Omit<ServiceStatus, 'url' | 'host' | 'port' | 'maxUploadBytes'>> {
    const counts: Partial<Record<AnalysisState, number>> = {};
    for (const a of await this.workbench.analyses()) counts[a.state] = (counts[a.state] ?? 0) + 1;
    const config = await readConfig(this.setup.configPath).catch(() => undefined);
    return {
      ...(await this.info()),
      startedAt: this.startedAt,
      ...(this.pausedAt ? { pausedAt: this.pausedAt } : {}),
      workDirectory: this.setup.workDirectory,
      configPath: this.setup.configPath,
      analyses: counts,
      concurrency: config ? concurrencyOf(config).analyses : 0,
    };
  }

  async setRunState(state: ServiceRunState): Promise<void> {
    if (state === this.runState) return;
    this.runState = state;
    this.pausedAt = state === 'paused' ? new Date().toISOString() : undefined;
    this.workbench.hold(state === 'paused');
    this.note(
      'info',
      state === 'paused'
        ? 'Paused: new analyses are refused and those waiting do not start'
        : 'Started: taking analyses again',
    );
  }

  private open() {
    if (this.runState === 'paused')
      throw new HostError(
        'The analysis service is paused; start it again in its control panel',
        503,
      );
  }

  /* Profiles */

  async profiles(): Promise<ProfileList> {
    let text: string;
    try {
      text = await readFile(this.profilesPath, 'utf8');
    } catch {
      return DEFAULT_PROFILES;
    }
    let data: { default?: unknown; profiles?: unknown };
    try {
      data = JSON.parse(text) as typeof data;
    } catch {
      throw new HostError('Invalid JSON in ' + this.profilesPath, 409);
    }
    if (!Array.isArray(data.profiles) || !data.profiles.length)
      throw new HostError(this.profilesPath + ' must list at least one profile', 409);
    const profiles = data.profiles.map((p, i) => {
      try {
        return profileOf(p);
      } catch (error) {
        throw new HostError(
          `Profile ${i + 1} in ${this.profilesPath}: ${(error as Error).message}`,
          409,
        );
      }
    });
    const fallback = profiles[0]!.name;
    const chosen = typeof data.default === 'string' ? data.default : fallback;
    return {
      default: profiles.some((p) => p.name === chosen) ? chosen : fallback,
      profiles,
    };
  }

  private change(edit: (list: ProfileList) => ProfileList): Promise<ProfileList> {
    const next = this.saving.then(async () => {
      const list = edit(await this.profiles());
      await writeJson(this.profilesPath, list);
      return list;
    });
    this.saving = next.catch(() => {});
    return next;
  }

  async saveProfile(name: string, value: AnalysisProfile): Promise<ProfileList> {
    const profile = profileOf(value);
    try {
      checkAgentChoices(await readConfig(this.setup.configPath), choicesOf(profile));
    } catch (error) {
      throw error instanceof HostError ? error : new HostError((error as Error).message);
    }
    const list = await this.change((list) => {
      const at = list.profiles.findIndex((p) => p.name === name);
      if (profile.name !== name && list.profiles.some((p) => p.name === profile.name))
        throw new HostError(`A profile named ${profile.name} exists already`, 409);
      const profiles = [...list.profiles];
      if (at < 0) profiles.push(profile);
      else profiles[at] = profile;
      return { default: list.default === name ? profile.name : list.default, profiles };
    });
    this.note(
      'info',
      profile.name === name ? `Saved profile ${name}` : `Saved profile ${name} as ${profile.name}`,
    );
    return list;
  }

  async deleteProfile(name: string): Promise<ProfileList> {
    const list = await this.change((list) => {
      if (!list.profiles.some((p) => p.name === name))
        throw new HostError('Unknown profile ' + name, 404);
      const profiles = list.profiles.filter((p) => p.name !== name);
      if (!profiles.length) throw new HostError('The last profile cannot be deleted', 409);
      return { default: list.default === name ? profiles[0]!.name : list.default, profiles };
    });
    this.note('info', `Deleted profile ${name}`);
    return list;
  }

  async setDefaultProfile(name: string): Promise<ProfileList> {
    const list = await this.change((list) => {
      if (!list.profiles.some((p) => p.name === name))
        throw new HostError('Unknown profile ' + name, 404);
      return { ...list, default: name };
    });
    this.note('info', `Analyses that name no profile use ${name}`);
    return list;
  }

  async options(): Promise<ProfileOptions> {
    const view = await configView(this.setup.configPath);
    return {
      agents: view.options.agents,
      efforts: view.options.efforts,
      stages: view.options.stages,
      languages: LANGUAGE_OPTIONS,
      providers: view.providers.map((p) => p.name),
    };
  }

  /* Analyses */

  private decorate(summary: AnalysisSummary): ServiceAnalysis {
    const submission = this.submissions[summary.id];
    return {
      ...summary,
      ...(submission ? { profile: submission.profile, sourceBytes: submission.sourceBytes } : {}),
    };
  }

  private saveSubmissions(change: (all: Record<string, Submission>) => void) {
    const next = this.saving.then(async () => {
      change(this.submissions);
      await writeJson(this.submissionsPath, this.submissions);
    });
    this.saving = next.catch(() => {});
    return next;
  }

  async submit(request: SubmitRequest, log: AsyncIterable<Uint8Array>): Promise<ServiceAnalysis> {
    this.open();
    const profiles = await this.profiles();
    const name = request.profile ?? profiles.default;
    const profile = profiles.profiles.find((p) => p.name === name);
    if (!profile) throw new HostError('Unknown profile ' + name, 404);
    const config = await readConfig(this.setup.configPath);
    try {
      checkAgentChoices(config, choicesOf(profile));
    } catch (error) {
      throw new HostError(`Profile ${name}: ${(error as Error).message}`, 409);
    }
    await mkdir(this.uploads, { recursive: true, mode: 0o700 });
    const key = randomUUID();
    const temporary = join(this.uploads, key + '.part');
    const size = await store(temporary, log);
    const detected = await detectFormat(temporary, request.format).catch(() => undefined);
    if (!detected) {
      await rm(temporary, { force: true });
      throw new HostError(
        request.format
          ? `The upload is not a ${AGENT_NAMES[request.format]} session log`
          : `The upload is not a ${Object.values(AGENT_NAMES).join(', ')} session log`,
      );
    }
    const upload = join(this.uploads, key + '.jsonl');
    await rename(temporary, upload);
    const title =
      request.title ?? detected.title?.replace(/\s+/g, ' ').slice(0, 200) ?? 'Uploaded session';
    let summary: AnalysisSummary;
    try {
      summary = await this.workbench.startFile({
        format: detected.format,
        source: upload,
        title,
        agents: choicesOf(profile),
        language: request.language ?? profile.language ?? config.language ?? 'en',
        details:
          (request.details ?? (profile.details ?? config.details) === 'all') ? 'all' : 'none',
      });
    } catch (error) {
      await rm(upload, { force: true });
      throw error;
    }
    await this.saveSubmissions((all) => {
      all[summary.id] = {
        profile: name,
        upload,
        sourceBytes: size,
        submittedAt: new Date().toISOString(),
      };
    });
    this.note(
      'info',
      `Accepted ${AGENT_NAMES[detected.format]} log “${title}” (${sizeText(size)}) as ${summary.id} with profile ${name}`,
    );
    return this.decorate(summary);
  }

  async analyses(): Promise<readonly ServiceAnalysis[]> {
    const list = await this.workbench.analyses();
    this.transitions(list);
    return list.map((a) => this.decorate(a));
  }

  async analysis(id: string): Promise<ServiceAnalysis> {
    const summary = await this.workbench.summary(id);
    this.transitions([summary]);
    return this.decorate(summary);
  }

  async result(id: string): Promise<ServiceResult> {
    const snapshot = await this.workbench.analysis(id);
    const last = snapshot.frames.at(-1);
    return {
      summary: this.decorate(snapshot.summary),
      ...(last ? { snapshot: last.snapshot, labels: last.labels } : {}),
      ...(snapshot.presentation ? { presentation: snapshot.presentation } : {}),
    };
  }

  async control(id: string, action: ServiceControl): Promise<ServiceAnalysis> {
    if (action !== 'cancel' && action !== 'resume')
      throw new HostError('Unknown action ' + String(action));
    if (action === 'resume') this.open();
    const summary = await this.workbench.control(id, action);
    this.note('info', `${action === 'cancel' ? 'Stopping' : 'Resuming'} ${id}`);
    return this.decorate(summary);
  }

  async requestDetails(id: string, request: DetailRequest): Promise<ServiceAnalysis> {
    this.open();
    const summary = await this.workbench.requestDetails(id, request);
    this.note(
      'info',
      `Writing ${request.targets === 'all' ? 'every detail card' : `${request.targets.length} detail cards`} of ${id}`,
    );
    return this.decorate(summary);
  }

  async replaceSource(id: string, log: AsyncIterable<Uint8Array>): Promise<ServiceAnalysis> {
    const summary = await this.workbench.summary(id);
    if (summary.state === 'running' || summary.state === 'queued' || summary.state === 'watching')
      throw new HostError('The analysis is running; replace its log once it has stopped', 409);
    const submission = this.submissions[id];
    const upload = submission?.upload ?? summary.source;
    if (!upload || !summary.format)
      throw new HostError('The analysis records no uploaded log', 409);
    const temporary = upload + '.' + randomUUID() + '.part';
    const size = await store(temporary, log);
    if (!(await detectFormat(temporary, summary.format).catch(() => undefined))) {
      await rm(temporary, { force: true });
      throw new HostError(`The upload is not a ${AGENT_NAMES[summary.format]} session log`);
    }
    await rename(temporary, upload);
    if (submission)
      await this.saveSubmissions((all) => (all[id] = { ...submission, sourceBytes: size }));
    this.note('info', `Replaced the log of ${id} (${sizeText(size)})`);
    return this.decorate(await this.workbench.summary(id));
  }

  async deleteAnalysis(id: string): Promise<DeletedAnalysis> {
    const deleted = await this.workbench.deleteAnalysis(id);
    const submission = this.submissions[id];
    if (submission) {
      await rm(submission.upload, { force: true });
      await this.saveSubmissions((all) => delete all[id]);
    }
    this.states.delete(id);
    this.note('info', `Deleted ${id}`);
    return deleted;
  }

  async log(id: string, after: number): Promise<{ lines: string[]; next: number }> {
    await this.workbench.summary(id);
    const text = await readFile(
      join(this.setup.workDirectory, 'analyses', 'registry', id + '.log'),
      'utf8',
    ).catch(() => '');
    // A line still being written comes with the next read.
    const all = text.slice(0, text.lastIndexOf('\n') + 1).split('\n');
    all.pop();
    const from = Math.min(after, all.length);
    return { lines: all.slice(from), next: all.length };
  }

  exportPage(id: string): Promise<{ filename: string; html: string }> {
    return this.workbench.exportPage(id);
  }

  async files(id: string): Promise<{ files: ServiceFile[] }> {
    const { directory } = await this.workbench.summary(id);
    return { files: await listFiles(directory) };
  }

  async file(id: string, path: string): Promise<string> {
    const { directory } = await this.workbench.summary(id);
    const root = await realpath(directory).catch(() => resolve(directory));
    const wanted = resolve(root, path);
    const inside = relative(root, wanted);
    if (!inside || isAbsolute(inside) || inside.split(sep)[0] === '..' || inside === '.running')
      throw new HostError('Invalid file path');
    const real = await realpath(wanted).catch(() => {
      throw new HostError('No such file: ' + path, 404);
    });
    if (!real.startsWith(root + sep)) throw new HostError('Invalid file path');
    return real;
  }
}

const serveUsage = `Usage: tracemetis serve [--port ${SERVICE_DEFAULT_PORT}] [--host 127.0.0.1] [--open] [--paused]
                        [--max-upload-mb ${DEFAULT_MAX_UPLOAD_BYTES / 1024 / 1024}] [--rotate-token] [--work-dir <directory>]

Runs TraceMetis as an analysis service. Clients upload a session log to
  POST /api/v1/tracemetis/analyses?format=<format>&profile=<name>
and follow it with GET /api/v1/tracemetis/analyses/<id>, its /result, /log and /files; GET
/api/v1/tracemetis/profiles lists the analysis profiles: the agents and models analyses run on.
Analyses run here, on this computer's agent logins and saved providers.

The control panel at the printed address shows the service's state and log, starts and pauses
it, lists the analyses and edits the profiles. --paused starts it paused.

Every request needs the access token kept in <work-dir>/analysis-service/token, as
"Authorization: Bearer <token>"; the web app of this computer finds it by itself. The service
listens on this computer only unless --host names another address. --rotate-token replaces the
token. Press Ctrl+C to stop; analyses that run stop with it and continue with Resume.
`;

export async function runServe(
  args: readonly string[],
  output: CliOutput,
  version: string,
  stop: AbortSignal = new AbortController().signal,
): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        port: { type: 'string' },
        host: { type: 'string' },
        open: { type: 'boolean' },
        paused: { type: 'boolean' },
        'max-upload-mb': { type: 'string' },
        'rotate-token': { type: 'boolean' },
        'work-dir': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch {
    output.stderr(serveUsage);
    return 2;
  }
  const v = parsed.values;
  if (v.help) {
    output.stdout(serveUsage);
    return 0;
  }
  const port = v.port === undefined ? SERVICE_DEFAULT_PORT : Number(v.port);
  const megabytes = v['max-upload-mb'] === undefined ? undefined : Number(v['max-upload-mb']);
  if (
    !Number.isSafeInteger(port) ||
    port < 0 ||
    port > 65535 ||
    v.host === '' ||
    (megabytes !== undefined && !(Number.isSafeInteger(megabytes) && megabytes >= 1))
  ) {
    output.stderr(serveUsage);
    return 2;
  }
  const work = v['work-dir'] ? resolve(v['work-dir']) : defaultWorkDirectory();
  const directory = analysisServiceDirectory(work);
  const running = await readService(directory);
  if (running) {
    output.stderr(
      `The TraceMetis analysis service is already running (process ${running.pid}) at ${running.url}\n`,
    );
    return 1;
  }
  const service = await AnalysisService.open({
    workDirectory: directory,
    configPath: defaultConfigPath(),
    version,
    ...(v.paused ? { paused: true } : {}),
  });
  let server;
  try {
    server = await startAnalysisService(service, {
      port,
      fallback: v.port === undefined,
      ...(v.host ? { host: v.host } : {}),
      token: await savedToken(join(directory, 'token'), v['rotate-token'] === true),
      ...(megabytes ? { maxUploadBytes: megabytes * 1024 * 1024 } : {}),
    });
  } catch (error) {
    await service.close();
    output.stderr('TraceMetis: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  }
  await writeService(directory, {
    pid: process.pid,
    url: server.url,
    port: server.port,
    token: server.token,
    startedAt: new Date().toISOString(),
  });
  service.note(
    'info',
    `Listening at ${server.url}${v.paused ? '; paused until the control panel starts it' : ''}`,
  );
  const exposed = v.host && !['127.0.0.1', 'localhost', '::1'].includes(v.host);
  output.stdout(
    `The TraceMetis analysis service is ${v.paused ? 'paused' : 'running'}.\n\n` +
      `  API            ${server.url}\n` +
      `  Access token   ${server.token}\n` +
      `  Control panel  ${server.loginUrl}\n\n` +
      'Send the token as "Authorization: Bearer <token>". The web app on this computer finds it by\n' +
      'itself once its Settings name this address, as does:\n\n' +
      `  tracemetis config service.url ${server.url}\n\n` +
      (exposed
        ? `Listening on ${v.host}: anyone who can reach it and holds the token can run analyses.\n`
        : 'The service listens on this computer only.\n') +
      'Looking for the web app? Run "tracemetis web". Press Ctrl+C to stop.\n',
  );
  if (v.open) openBrowser(server.loginUrl);
  await new Promise<void>((done) => {
    const finish = () => {
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      stop.removeEventListener('abort', finish);
      done();
    };
    process.on('SIGINT', finish);
    process.on('SIGTERM', finish);
    if (stop.aborted) finish();
    else stop.addEventListener('abort', finish);
  });
  output.stderr('Stopping the analysis service…\n');
  service.note('info', 'Stopping');
  await server.close();
  await service.close();
  await removeService(directory);
  output.stderr('Stopped.\n');
  return 0;
}

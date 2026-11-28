import { createHash, randomBytes } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { diskSize } from '@tracemetis/local-store';
import { wantsDetail } from '@tracemetis/presentation';
import type { Action, GoalSnapshot, TraceEvent } from '@tracemetis/runtime';
import {
  extractSubagents,
  resolveSubagentLogs,
  traceName,
  type ResolvedSubagent,
} from '@tracemetis/trajectory';
import {
  AGENT_FORMATS,
  HostError,
  viewAnalysis,
  type ActionDetail,
  type AgentActionOptions,
  type AgentChoices,
  type AgentFormat,
  type AgentSetting,
  type AnalysisControl,
  type AnalysisData,
  type AnalysisMode,
  type AnalysisSnapshot,
  type AnalysisState,
  type AnalysisSummary,
  type CleanUpRequest,
  type CleanUpResult,
  type ConfigInput,
  type DeletedAnalysis,
  type DetailRequest,
  type AgentModelsRequest,
  type AgentModelsResult,
  type AgentTestRequest,
  type AgentTestResult,
  type DiscoverModelsRequest,
  type DiscoverModelsResult,
  type ConfigView,
  type ConsentState,
  type HealthEntry,
  type HealthTarget,
  type HostEvent,
  type PathCompletion,
  type ScanProgress,
  type ScanSourcesRequest,
  type ServiceBinding,
  type ServiceProbe,
  type ServiceProbeRequest,
  type ServiceSettingInput,
  type ServiceState,
  type SessionActions,
  type SessionEntry,
  type SshTarget,
  type StartAnalysesRequest,
  type SubagentSummary,
  type Theme,
  type WebHost,
} from '@tracemetis/web';
import {
  acceptedCards,
  agentUsage,
  analysisPaths,
  analysisView,
  readAnalysisFiles,
  readPresentation,
  renderAnalysisPage,
  type AnalysisFiles,
  type PresentationState,
} from './analysis-files.js';
import { resolveAgents, type AgentOverrides } from './agents.js';
import { agentTargets, pingAgent, type AgentTester } from './connectivity.js';
import { completePath, expandHome } from './paths.js';
import {
  DEFAULT_CONCURRENCY,
  LANGUAGES,
  MAX_CONCURRENCY,
  STAGES,
  concurrencyOf,
  readConfig,
  scanOf,
  setConfigValue,
  unsetConfigValue,
  writeConfig,
  type DetailsSetting,
  type Language,
  type UserConfig,
} from './config.js';
import {
  configView,
  discoverAgentModels,
  discoverModels,
  saveConfigView,
  saveServiceView,
  type AgentModelLister,
} from './config-editor.js';
import {
  HEALTH_AGENTS,
  listOwnModels,
  observeModelCalls,
  type CallOutcome,
  type HealthAgent,
  type HealthProbes,
} from './health.js';
import { RunReader } from './frames.js';
import { writeJson } from './goal-run.js';
import type { CliOutput } from './index.js';
import { SessionLibrary, blocked, type LibraryOptions } from './library.js';
import { ServiceClient, runRemote, serviceTarget, writeBinding } from './service-client.js';
import { localService } from './service-file.js';
import { convertTrajectory } from './trajectory.js';

export type AnalysisRunner = (
  args: readonly string[],
  output: CliOutput,
  host: { signal: AbortSignal; configuration: UserConfig },
) => Promise<number>;

export interface WorkbenchOptions {
  readonly workDirectory: string;
  readonly configPath: string;
  readonly version: string;
  /**
   * A viewer shows the analyses a command runs; it has no library and starts nothing. `api`
   * runs the analyses of the analysis service: logs it is given, without a library.
   */
  readonly mode: 'service' | 'viewer' | 'api';
  readonly roots?: LibraryOptions['roots'];
  readonly ssh?: LibraryOptions['ssh'];
  readonly pollMs?: number;
  /**
   * How often followed sessions are checked, and how long a log must stay unchanged before a
   * tail shorter than a batch is analyzed.
   */
  readonly follow?: { readonly pollMs: number; readonly quietMs: number };
  readonly runAnalysis?: AnalysisRunner;
  /**
   * Checks agent logins and providers when the service starts, when a provider is saved and
   * when asked; model calls of analyses keep them current in between. Without probes nothing is
   * checked.
   */
  readonly health?: HealthProbes;
  /** Replaces asking the agents themselves which models their logins offer. */
  readonly agentModels?: AgentModelLister;
  /** Replaces sending each agent and model a short message in a connectivity test. */
  readonly testAgent?: AgentTester;
}

/** A followed session continues at once with this many new actions, the default batch minimum. */
const FOLLOW_BATCH = 22;
const FOLLOW_QUIET_MS = 60_000;
const FOLLOW_POLL_MS = 10_000;

/** `<work>/analyses/registry/<id>.json`: every analysis the service lists. */
interface AnalysisRecord {
  readonly id: string;
  readonly directory: string;
  readonly mode: AnalysisMode;
  readonly format?: AgentFormat;
  readonly source?: string;
  readonly title?: string;
  readonly session?: string;
  readonly createdAt: string;
  readonly origin: 'service' | 'command';
  /** Why the first run failed before it wrote anything. */
  readonly error?: string;
  /** Agent and model flags chosen when it was started; a resume reads them from its manifest. */
  readonly agentArgs?: readonly string[];
  /** Chosen when it was started; a resume reads it from its manifest. */
  readonly language?: Language;
  /** Whether it writes every detail card, chosen when it was started; then in its manifest. */
  readonly details?: DetailsSetting;
  /** Parent analysis ID when this run analyzes a delegated subagent. */
  readonly parentAnalysis?: string;
  /** Subagent ID (`sa-N`) within `parentAnalysis`. */
  readonly subagentId?: string;
}

const AGENT_FIELDS = ['client', 'provider', 'model', 'effort'] as const;

/** Choices made in the start dialog, over the saved settings; they must resolve with them. */
function overridesOf(config: UserConfig, choices: AgentChoices): AgentOverrides {
  if (!choices || typeof choices !== 'object' || !choices.agent || !choices.stages)
    throw new HostError('Expected agent choices with agent and stages');
  const check = (setting: AgentSetting | undefined, where: string) => {
    if (setting === undefined) return;
    if (!setting || typeof setting !== 'object') throw new HostError(`Invalid choice for ${where}`);
    for (const field of AGENT_FIELDS) {
      const value = setting[field];
      if (value !== undefined && (typeof value !== 'string' || /[\r\n\0]/u.test(value)))
        throw new HostError(`Invalid ${field} for ${where}`);
    }
    if (setting.provider && !Object.hasOwn(config.providers, setting.provider))
      throw new HostError(`${where}: provider “${setting.provider}” is not defined`);
  };
  check(choices.agent, 'the default');
  for (const [stage, setting] of Object.entries(choices.stages)) {
    if (!STAGES.some((s) => s === stage)) throw new HostError('Unknown stage ' + stage);
    check(setting, stage);
  }
  const pick = (setting: AgentSetting | undefined) =>
    Object.fromEntries(AGENT_FIELDS.flatMap((f) => (setting?.[f] ? [[f, setting[f]]] : [])));
  const overrides: AgentOverrides = {
    default: pick(choices.agent),
    ...Object.fromEntries(STAGES.map((s) => [s, pick(choices.stages[s])])),
  };
  try {
    resolveAgents(config, overrides);
  } catch (error) {
    throw new HostError((error as Error).message);
  }
  return overrides;
}

/** Checks agent choices against the configuration as a start does; a HostError says why not. */
export function checkAgentChoices(config: UserConfig, choices: AgentChoices): void {
  overridesOf(config, choices);
}

/** Flags of `tracemetis analyze` for choices made in the start dialog. */
function agentArgs(config: UserConfig, choices: AgentChoices | undefined): string[] {
  if (choices === undefined) return [];
  const overrides = overridesOf(config, choices);
  const flags = { client: 'agent', provider: 'provider', model: 'model', effort: 'effort' };
  return (['default', ...STAGES] as const).flatMap((layer) =>
    AGENT_FIELDS.flatMap((field) => {
      const value = overrides[layer]?.[field];
      return value ? [`--${layer === 'default' ? '' : layer + '-'}${flags[field]}`, value] : [];
    }),
  );
}

interface Job {
  readonly id: string;
  readonly args: readonly string[];
  readonly live: boolean;
  /** It runs on the analysis service, so no local limit holds it back. */
  readonly remote: boolean;
  /** It only follows what runs on the analysis service, as after a restart of this app. */
  readonly attach: boolean;
  /** It only writes detail cards of a finished tree; more can be asked for meanwhile. */
  readonly details: boolean;
  /** Complete analyses that may run while this one starts, when its batch chose a number. */
  readonly limit?: number;
  readonly controller: AbortController;
  state: 'queued' | 'running';
  /** Runs after this job ends, such as finishing a watched log. */
  then?: () => void;
}

interface Tracked {
  record: AnalysisRecord;
  readonly reader: RunReader;
  files?: AnalysisFiles;
  analyzing?: { from: number; to: number };
  summary?: AnalysisSummary;
  signature: string;
  checkedAt: number;
  /** When the source log was last measured. */
  sourceCheckedAt: number;
  log: string[];
  /** Error of the last run this process started, until the next one starts. */
  lastError?: string;
  presentation?: { key: string; value: PresentationState };
  subagentCache?: { key: string; resolved: readonly ResolvedSubagent[] };
  subagentCounts?: Map<string, number>;
  /** Detail cards asked for while others are written; the next run writes them. */
  moreDetails?: readonly string[] | 'all';
}

const LOG_LINES = 2000;

/** The goal phase finished the latest tree, so its detail cards can be written. */
const treeFinished = (files: AnalysisFiles | undefined) =>
  !!files?.manifest && (files.state?.phase === 'presentation' || files.state?.phase === 'complete');

export const analysisId = (directory: string) =>
  createHash('sha256').update(resolve(directory)).digest('hex').slice(0, 12);

const slug = (text: string) =>
  text
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .toLowerCase() || 'analysis';

async function signatureOf(paths: readonly string[], directory: string): Promise<string> {
  const parts = await Promise.all(
    paths.map((path) =>
      stat(path).then(
        (s) => `${s.mtimeMs}:${s.size}`,
        () => '-',
      ),
    ),
  );
  const entries = await readdir(directory).then(
    (names) => names.length,
    () => -1,
  );
  return parts.join('|') + '|' + entries;
}

function detailOf(
  actions: readonly ActionDetail['action'][],
  events: readonly ActionDetail['events'][number][],
  index: number,
): ActionDetail {
  const action = actions[index - 1];
  if (!Number.isSafeInteger(index) || !action) throw new HostError('Unknown action ' + index, 404);
  const wanted = new Set(action.eventIds);
  return { index, action, events: events.filter((e) => wanted.has(e.id)) };
}

/** Runs and watches analyses for the web service; one instance per process. */
export class Workbench implements WebHost {
  private readonly listeners = new Set<(event: HostEvent) => void>();
  private readonly tracked = new Map<string, Tracked>();
  private readonly jobs = new Map<string, Job>();
  private readonly queue: Job[] = [];
  /** Complete analyses that run at once, from the configuration; live ones always start. */
  private analysisLimit: number = DEFAULT_CONCURRENCY.analyses;
  private readonly running = new Set<Promise<void>>();
  private readonly registry: string;
  private timer: NodeJS.Timeout | undefined;
  private polling = false;
  private registryCheckedAt = 0;
  private followedAt = 0;
  private following: Promise<void> | undefined;
  private listTimer: NodeJS.Timeout | undefined;
  private closed = false;
  private held = false;
  /** Aborted on close, which stops connectivity tests. */
  private readonly lifetime = new AbortController();
  private focus: string | undefined;

  private library: SessionLibrary | undefined;
  /** By `kind:id`; agents first, then providers in the order of the configuration. */
  private readonly health = new Map<string, HealthEntry>();
  private readonly checks = new Map<string, Promise<void>>();
  private readonly actions = new Map<
    string,
    {
      readonly job: Promise<readonly HealthEntry[]>;
      readonly controller: AbortController;
      readonly action: 'install' | 'login';
    }
  >();
  private stopObserving: (() => void) | undefined;

  /** Deleted in this process; a registry read that raced the deletion must not list them again. */
  private readonly deleted = new Set<string>();

  private constructor(private readonly options: WorkbenchOptions) {
    this.registry = join(options.workDirectory, 'analyses', 'registry');
  }

  /** A directory the service created under `<work>/analyses/`, never the registry itself. */
  private stored(directory: string): boolean {
    const path = relative(resolve(this.options.workDirectory, 'analyses'), resolve(directory));
    const first = path.split(sep)[0];
    return !!path && !isAbsolute(path) && first !== '..' && first !== 'registry';
  }

  static async open(options: WorkbenchOptions): Promise<Workbench> {
    const workbench = new Workbench(options);
    if (options.mode === 'service') {
      workbench.library = await SessionLibrary.open({
        workDirectory: options.workDirectory,
        ...(options.roots ? { roots: options.roots } : {}),
        ...(options.ssh ? { ssh: options.ssh } : {}),
        concurrency: async () => concurrencyOf(await readConfig(options.configPath)).scan,
        scope: async () => scanOf(await readConfig(options.configPath)),
        onChange: (change) => workbench.libraryChanged(change),
      });
    }
    if (options.mode !== 'viewer')
      workbench.limitFrom(await readConfig(options.configPath).catch(() => undefined));
    await mkdir(workbench.registry, { recursive: true, mode: 0o700 });
    if (options.mode !== 'viewer') await workbench.loadRegistry();
    if (options.mode === 'service') workbench.reattach();
    workbench.timer = setInterval(() => void workbench.poll(), options.pollMs ?? 500);
    workbench.timer.unref();
    if (workbench.library && options.health) {
      workbench.stopObserving = observeModelCalls((outcome) => workbench.observed(outcome));
      void workbench.checkHealth().catch(() => {});
    }
    return workbench;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort();
    this.stopObserving?.();
    clearInterval(this.timer);
    clearTimeout(this.listTimer);
    this.queue.length = 0;
    for (const job of this.jobs.values()) job.controller.abort();
    const actions = [...this.actions.values()];
    for (const action of actions) action.controller.abort();
    await Promise.allSettled([...this.running, ...actions.map((a) => a.job)]);
    await this.library?.close();
    await Promise.allSettled([...this.sourceChecks.values()]);
    await Promise.allSettled([...this.checks.values()]);
    this.listeners.clear();
  }

  subscribe(listener: (event: HostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: HostEvent) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A failing subscriber must not stop delivery to the others.
      }
    }
  }

  private libraryChanged(change: 'sessions' | 'scan' | 'consent' | 'sources') {
    if (change === 'scan' && this.library)
      this.emit({ type: 'scan', scan: this.library.scanProgress });
    else if (change === 'sessions') {
      this.retitle();
      this.emit({ type: 'sessions', counts: this.library?.counts ?? {} });
    } else void this.state().then((state) => this.emit({ type: 'state', state }));
  }

  /** Analyses carry their session's title, so a scan that renames a session renames them too. */
  private retitle() {
    let changed = false;
    for (const t of this.tracked.values()) {
      const session = t.record.session && this.library?.get(t.record.session);
      if (!t.summary || !session || session.title === undefined) continue;
      if (session.title === t.summary.title) continue;
      t.summary = this.summarize(t);
      this.emit({ type: 'analysis', id: t.record.id });
      changed = true;
    }
    if (changed) this.analysesChanged();
  }

  private requireLibrary(): SessionLibrary {
    if (!this.library)
      throw new HostError('This temporary viewer only shows the running analysis.', 501);
    return this.library;
  }

  async state(): Promise<ServiceState> {
    return {
      version: this.options.version,
      mode: this.options.mode === 'viewer' ? 'viewer' : 'service',
      workDirectory: this.options.workDirectory,
      consent: this.library?.consent ?? { decided: true, granted: false },
      scan: this.library?.scanProgress ?? {
        state: 'idle',
        found: 0,
        converted: 0,
        failed: 0,
        pending: 0,
      },
      scanRoots: this.library?.scanRoots ?? {},
      defaultScanRoots: this.library?.defaultScanRoots ?? {},
      sessionCounts: this.library?.counts ?? {},
      analysisCount: this.tracked.size,
      ...(this.focus ? { focus: this.focus } : {}),
      health: this.healthList(),
      // A configuration file that does not read leaves the pages in the system's colors.
      theme: (await readConfig(this.options.configPath).catch(() => undefined))?.theme ?? 'auto',
    };
  }

  /** The viewer may set it too: it is the same person's configuration file. */
  async setTheme(theme: Theme): Promise<ServiceState> {
    try {
      await writeConfig(this.options.configPath, (config) => {
        if (theme === 'auto') delete config.theme;
        else setConfigValue(config, 'theme', theme);
        return true;
      });
    } catch (error) {
      throw new HostError((error as Error).message);
    }
    const state = await this.state();
    this.emit({ type: 'state', state });
    return state;
  }

  /* Agent logins and providers */

  private healthList(): HealthEntry[] {
    return [...this.health.values()];
  }

  private setHealth(target: HealthTarget, change: Omit<HealthEntry, 'kind' | 'id'>) {
    const key = target.kind + ':' + target.id;
    const before = this.health.get(key);
    const next: HealthEntry = { kind: target.kind, id: target.id, ...change };
    this.health.set(key, next);
    if (
      before?.state !== next.state ||
      before.detail !== next.detail ||
      before.failed !== next.failed
    )
      this.emit({ type: 'health', health: this.healthList() });
  }

  async checkHealth(target?: HealthTarget): Promise<readonly HealthEntry[]> {
    this.requireLibrary();
    const probes = this.options.health;
    if (!probes) return this.healthList();
    const providers = (await readConfig(this.options.configPath)).providers;
    const targets: HealthTarget[] = target
      ? [target]
      : [
          ...HEALTH_AGENTS.map((id) => ({ kind: 'agent' as const, id })),
          ...Object.keys(providers).map((id) => ({ kind: 'provider' as const, id })),
        ];
    if (!target) {
      // Keep agents first and providers in the order of the configuration.
      const known = new Map(this.health);
      this.health.clear();
      for (const t of targets) {
        const key = t.kind + ':' + t.id;
        this.health.set(key, known.get(key) ?? { ...t, state: 'unknown' });
      }
    }
    await Promise.all(
      targets.map((t) => {
        const key = t.kind + ':' + t.id;
        const running = this.checks.get(key);
        if (running) return running;
        if (t.kind === 'agent' && !HEALTH_AGENTS.includes(t.id as HealthAgent))
          throw new HostError('Unknown agent ' + t.id);
        const provider = t.kind === 'provider' ? providers[t.id] : undefined;
        if (t.kind === 'provider' && !provider) {
          if (this.health.delete(key)) this.emit({ type: 'health', health: this.healthList() });
          throw new HostError('Unknown provider ' + t.id, 404);
        }
        const previous = this.health.get(key);
        if (previous?.state === 'installing' || previous?.state === 'signing-in') return;
        this.setHealth(t, {
          state: 'checking',
          ...(previous?.detail ? { detail: previous.detail } : {}),
        });
        const check = (async () => {
          const result = await (
            provider ? probes.provider(provider) : probes.agent(t.id as HealthAgent)
          ).catch((error: unknown) => ({
            state: 'unknown' as const,
            detail: error instanceof Error ? error.message : String(error),
          }));
          if (this.closed) return;
          const client = t.id as HealthAgent;
          const install =
            t.kind === 'agent' && result.state === 'missing'
              ? probes.installCommand?.(client)
              : undefined;
          const login =
            t.kind === 'agent' && result.state === 'down'
              ? probes.loginCommand?.(client)
              : undefined;
          this.setHealth(t, {
            state: result.state,
            detail: result.detail,
            checkedAt: new Date().toISOString(),
            source: 'check',
            ...(install ? { install } : {}),
            ...(login ? { login } : {}),
          });
        })().finally(() => this.checks.delete(key));
        this.checks.set(key, check);
        return check;
      }),
    );
    return this.healthList();
  }

  installAgent(id: string, options?: AgentActionOptions): Promise<readonly HealthEntry[]> {
    return this.agentAction(id, 'install', options);
  }

  logInAgent(id: string, options?: AgentActionOptions): Promise<readonly HealthEntry[]> {
    return this.agentAction(id, 'login', options);
  }

  /** Stops a browser sign-in that is still waiting; the agent shows as not logged in. */
  async cancelAgentAction(id: string): Promise<readonly HealthEntry[]> {
    this.requireLibrary();
    const running = this.actions.get(id);
    if (running?.action !== 'login') return this.healthList();
    running.controller.abort();
    return running.job;
  }

  /**
   * Runs an agent's install or browser sign-in, then checks it again. Until it ends, checks
   * leave the agent alone; a second request joins the running one. A sign-in stopped by
   * `cancelAgentAction` or out of time is no failure: the agent shows as not logged in again.
   */
  private async agentAction(
    id: string,
    action: 'install' | 'login',
    options: AgentActionOptions = {},
  ): Promise<readonly HealthEntry[]> {
    this.requireLibrary();
    if (!HEALTH_AGENTS.includes(id as HealthAgent)) throw new HostError('Unknown agent ' + id);
    const client = id as HealthAgent;
    const probes = this.options.health;
    const install = action === 'install';
    const command = install ? probes?.installCommand?.(client) : probes?.loginCommand?.(client);
    if (!probes || !(install ? probes.install : probes.logIn) || !command)
      throw new HostError(
        install
          ? `TraceMetis cannot install ${id}; install it yourself`
          : `TraceMetis cannot log in to ${id}; log in yourself`,
      );
    const running = this.actions.get(id);
    if (running) return options.background ? this.healthList() : running.job;
    const target: HealthTarget = { kind: 'agent', id };
    const keep = install ? { install: command } : { login: command };
    const controller = new AbortController();
    const job = (async () => {
      this.setHealth(target, {
        state: install ? 'installing' : 'signing-in',
        detail: `Running ${command}`,
        ...keep,
      });
      try {
        const signal = controller.signal;
        await (install
          ? probes.install!(client, signal)
          : probes.logIn!(
              client,
              (url) => {
                if (!this.closed)
                  this.setHealth(target, {
                    state: 'signing-in',
                    detail: 'Finish signing in in your browser',
                    signInUrl: url,
                    ...keep,
                  });
              },
              signal,
            ));
      } catch (error) {
        const name = error instanceof Error ? error.name : '';
        const gaveUp = !install && (name === 'AbortError' || name === 'TimeoutError');
        const message = gaveUp
          ? name === 'AbortError'
            ? 'Sign-in cancelled'
            : 'Sign-in timed out; log in again when you are ready'
          : error instanceof Error
            ? error.message
            : String(error);
        if (!this.closed)
          this.setHealth(target, {
            state: install ? 'missing' : 'down',
            detail: message,
            checkedAt: new Date().toISOString(),
            source: 'check',
            ...keep,
            ...(gaveUp ? {} : { failed: action }),
          });
        if (gaveUp) return this.healthList();
        throw new HostError(message);
      }
      if (this.closed) return this.healthList();
      this.setHealth(target, {
        state: 'checking',
        detail: install ? 'Installed; checking it' : 'Signed in; checking it',
      });
      return this.checkHealth(target);
    })().finally(() => this.actions.delete(id));
    this.actions.set(id, { job, controller, action });
    if (!options.background) return job;
    job.catch(() => {});
    return this.healthList();
  }

  /**
   * A call that answered shows the agent or provider working; one that could not reach the
   * endpoint, or was refused authentication, shows it failing. Other failures say nothing
   * about either.
   */
  private observed(outcome: CallOutcome) {
    if (outcome.status === 'cancelled' || this.closed) return;
    const target: HealthTarget | undefined = outcome.provider
      ? { kind: 'provider', id: outcome.provider }
      : HEALTH_AGENTS.includes(outcome.client as HealthAgent)
        ? { kind: 'agent', id: outcome.client }
        : undefined;
    if (!target) return;
    const before = this.health.get(target.kind + ':' + target.id);
    const at = { checkedAt: new Date().toISOString(), source: 'call' as const };
    const refused =
      outcome.failure === 'authentication-required' ||
      outcome.failure === 'authentication-rejected';
    if (outcome.status === 'completed')
      this.setHealth(target, {
        state: 'ok',
        detail: before?.state === 'ok' && before.detail ? before.detail : 'Answered a model call',
        ...at,
      });
    else if (refused)
      this.setHealth(target, {
        state: 'down',
        detail:
          target.kind === 'provider'
            ? 'Refused the API key during an analysis'
            : 'Not logged in, or the login was refused, during an analysis',
        ...at,
      });
    else if (outcome.failure === 'unavailable' && target.kind === 'provider')
      this.setHealth(target, {
        state: 'down',
        detail: 'Could not be reached during an analysis',
        ...at,
      });
  }

  setConsent(granted: boolean): Promise<ConsentState> {
    return this.requireLibrary().setConsent(granted);
  }

  async sessions(): Promise<readonly SessionEntry[]> {
    return this.library?.visible() ?? [];
  }

  async scan(target?: string): Promise<ScanProgress> {
    const library = this.requireLibrary();
    if (target) await library.checkTarget(target);
    return library.scan(target);
  }

  importSession(path: string, format?: AgentFormat, target?: string): Promise<SessionEntry> {
    return this.requireLibrary().import(path, format, target);
  }

  completePath(path: string, target?: string): Promise<PathCompletion> {
    const library = this.requireLibrary();
    return target ? library.completeRemote(path, target) : completePath(path);
  }

  sshTargets(): Promise<readonly SshTarget[]> {
    return this.requireLibrary().targets();
  }

  async followSession(id: string, follow: boolean): Promise<SessionEntry> {
    if (this.options.mode === 'viewer')
      throw new HostError('Following needs the TraceMetis service', 501);
    const entry = await this.requireLibrary().setFollow(id, follow);
    if (follow) void this.followUp();
    return entry;
  }

  async sessionActions(id: string): Promise<SessionActions> {
    const { entry, actions } = await this.requireLibrary().trajectory(id);
    return { session: entry, actions };
  }

  async sessionActionDetail(id: string, index: number): Promise<ActionDetail> {
    const { actions, events } = await this.requireLibrary().trajectory(id);
    return detailOf(actions, events, index);
  }

  /**
   * Continues the latest analysis of each followed session once its log has new actions: as
   * soon as a batch's worth has gathered, or a smaller tail once the log has been quiet. Only a
   * complete analysis continues, so a failed or stopped one waits for the person.
   */
  private followUp(): Promise<void> {
    if (this.following) return this.following;
    this.followedAt = Date.now();
    this.following = (async () => {
      for (const entry of this.library?.list() ?? []) {
        if (!entry.follow || this.closed) continue;
        const latest = [...this.tracked.values()]
          .filter((t) => t.record.session === entry.id)
          .sort((a, b) => a.record.createdAt.localeCompare(b.record.createdAt))
          .at(-1);
        if (!latest || this.jobs.has(latest.record.id) || latest.files?.active) continue;
        await this.checkSource(latest, true);
        const summary = this.summarize(latest);
        const pending = (summary.sourceActions ?? 0) - summary.analyzedActions;
        if (summary.state !== 'complete' || pending <= 0) continue;
        const written = (await stat(entry.path).catch(() => undefined))?.mtimeMs ?? 0;
        const quiet = this.options.follow?.quietMs ?? FOLLOW_QUIET_MS;
        if (pending < FOLLOW_BATCH && Date.now() - written < quiet) continue;
        await this.control(latest.record.id, 'resume').catch((error: unknown) =>
          this.append(
            latest,
            `Following could not continue: ${error instanceof Error ? error.message : String(error)}\n`,
          ),
        );
      }
    })().finally(() => (this.following = undefined));
    return this.following;
  }

  private get lastUsedPath() {
    return join(this.options.workDirectory, 'analyses', 'last-agents.json');
  }

  async config(): Promise<ConfigView> {
    this.requireLibrary();
    const found = await configView(this.options.configPath);
    const local = await localService(this.options.workDirectory);
    const view: ConfigView =
      local && found.service
        ? { ...found, service: { ...found.service, local: { url: local.url } } }
        : found;
    const last = await readFile(this.lastUsedPath, 'utf8').then(
      (text) => JSON.parse(text) as AgentChoices,
      () => undefined,
    );
    return last ? { ...view, lastUsed: last } : view;
  }

  async saveConfig(input: ConfigInput): Promise<ConfigView> {
    this.requireLibrary();
    const before = (await readConfig(this.options.configPath)).providers;
    const view = await saveConfigView(this.options.configPath, input);
    this.limitFrom(await readConfig(this.options.configPath));
    await this.library?.rescope();
    this.emit({ type: 'config' });
    if (this.options.health) {
      const after = (await readConfig(this.options.configPath)).providers;
      const gone = Object.keys(before).filter((name) => !Object.hasOwn(after, name));
      for (const name of gone) this.health.delete('provider:' + name);
      if (gone.length) this.emit({ type: 'health', health: this.healthList() });
      for (const [name, provider] of Object.entries(after))
        if (JSON.stringify(provider) !== JSON.stringify(before[name]))
          void this.checkHealth({ kind: 'provider', id: name }).catch(() => {});
    }
    return view;
  }

  /** Folders that come to the agent's own are not saved, so the agent's own follow its home. */
  async setScanSources(request: ScanSourcesRequest): Promise<ServiceState> {
    const library = this.requireLibrary();
    const { agent, folders } = request;
    if (!AGENT_FORMATS.includes(agent)) throw new HostError('Unknown agent ' + String(agent));
    const key = `scan.sources.${agent}`;
    const own = (list: readonly string[]) =>
      JSON.stringify(list.map((f) => resolve(expandHome(f.trim())))) ===
      JSON.stringify(library.defaultScanRoots[agent]);
    try {
      await writeConfig(this.options.configPath, (config) => {
        if (!folders || own(folders)) return unsetConfigValue(config, key);
        setConfigValue(config, key, folders);
        return true;
      });
    } catch (error) {
      throw new HostError((error as Error).message);
    }
    await library.rescope();
    this.emit({ type: 'config' });
    return this.state();
  }

  discoverModels(request: DiscoverModelsRequest): Promise<DiscoverModelsResult> {
    this.requireLibrary();
    return discoverModels(this.options.configPath, request);
  }

  agentModels(request: AgentModelsRequest): Promise<AgentModelsResult> {
    this.requireLibrary();
    return discoverAgentModels(request, this.options.agentModels ?? listOwnModels);
  }

  async testAgents(request: AgentTestRequest): Promise<AgentTestResult> {
    this.requireLibrary();
    const config = await readConfig(this.options.configPath);
    let resolved;
    try {
      resolved = resolveAgents(
        config,
        request.agents === undefined ? {} : overridesOf(config, request.agents),
      );
    } catch (error) {
      throw error instanceof HostError ? error : new HostError((error as Error).message);
    }
    const targets = agentTargets(resolved);
    if (request.dryRun) return { dryRun: true, entries: targets.map((t) => t.target) };
    const test = this.options.testAgent ?? pingAgent;
    const entries = await Promise.all(
      targets.map(async ({ target, choice }) => ({
        ...target,
        outcome: await test(choice, resolved.services, this.lifetime.signal),
      })),
    );
    return { dryRun: false, entries };
  }

  /* Analyses */

  private async loadRegistry(): Promise<void> {
    this.registryCheckedAt = Date.now();
    const names = await readdir(this.registry).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (this.tracked.has(id) || this.deleted.has(id)) continue;
      try {
        const record = JSON.parse(
          await readFile(join(this.registry, name), 'utf8'),
        ) as AnalysisRecord;
        if (record.id !== id || typeof record.directory !== 'string') continue;
        await this.track(record);
      } catch {
        // A pointer being written or edited by hand; the next check reads it again.
      }
    }
  }

  private async track(record: AnalysisRecord): Promise<Tracked> {
    const existing = this.tracked.get(record.id);
    if (existing) return existing;
    const tracked: Tracked = {
      record,
      reader: new RunReader(analysisPaths(record.directory).run),
      signature: '',
      checkedAt: 0,
      sourceCheckedAt: 0,
      log: [],
    };
    this.tracked.set(record.id, tracked);
    await this.refresh(tracked);
    return tracked;
  }

  private async refresh(t: Tracked): Promise<void> {
    t.files = await readAnalysisFiles(t.record.directory);
    const analyzing = t.files.active
      ? await t.reader.analyzing().catch(() => undefined)
      : undefined;
    if (analyzing) t.analyzing = analyzing;
    else delete t.analyzing;
    // A batch directory without its input yet: look again on the next poll.
    if (analyzing === null) t.signature = '';
    t.summary = this.summarize(t);
  }

  private summarize(t: Tracked): AnalysisSummary {
    const { record, files } = t;
    const job = this.jobs.get(record.id);
    const status = files?.state?.status;
    let state: AnalysisState;
    if (job?.state === 'queued') state = 'queued';
    else if (job || files?.active) state = status === 'watching' ? 'watching' : 'running';
    else if (status === 'complete' || status === 'failed' || status === 'cancelled') state = status;
    else if (!files?.manifest) state = record.error ? 'failed' : 'cancelled';
    else state = 'stopped';
    const error = job
      ? undefined
      : state === 'failed'
        ? (files?.state?.error ?? t.lastError ?? record.error)
        : t.lastError;
    const analyzed = files?.goals?.actions ?? 0;
    const entry = record.session ? this.library?.get(record.session) : undefined;
    const source = entry?.conversion?.actions;
    return {
      id: record.id,
      directory: record.directory,
      mode: files?.manifest?.mode ?? record.mode,
      state,
      ...(files?.state?.phase ? { phase: files.state.phase } : {}),
      ...(state === 'running' && files?.state?.phase === 'presentation' && files.state.details
        ? { details: files.state.details }
        : {}),
      ...((files?.manifest?.format ?? record.format)
        ? { format: (files?.manifest?.format ?? record.format)! }
        : {}),
      ...((record.source ?? files?.manifest?.sourcePath)
        ? { source: (record.source ?? files?.manifest?.sourcePath)! }
        : {}),
      title:
        entry?.title ??
        record.title ??
        traceName(record.source ?? files?.manifest?.sourcePath ?? record.directory),
      ...(record.session ? { session: record.session } : {}),
      createdAt: record.createdAt,
      ...(files?.updatedAt ? { updatedAt: files.updatedAt } : {}),
      batches: files?.goals?.batches ?? 0,
      goals: files?.goals?.goals ?? 0,
      analyzedActions: analyzed,
      observedActions: Math.max(files?.goals?.observedActions ?? 0, analyzed),
      ...(source !== undefined ? { sourceActions: source } : {}),
      ...(t.analyzing
        ? {
            analyzing: {
              ...t.analyzing,
              ...(files?.goals?.current?.from === t.analyzing.from
                ? { stage: files.goals.current.stage }
                : {}),
            },
          }
        : {}),
      ...(files && agentUsage(files).length ? { agents: agentUsage(files) } : {}),
      ...((files?.manifest?.language ?? record.language)
        ? { language: files?.manifest?.language ?? record.language }
        : {}),
      managed: !!job,
      ...(this.library && (job ? job.details : !files?.active) && treeFinished(files)
        ? { canRequestDetails: true }
        : {}),
      ...(this.stored(record.directory) ? { stored: true } : {}),
      ...(error ? { error } : {}),
      ...(state === 'complete' && files?.page
        ? { page: analysisPaths(record.directory).page }
        : {}),
      ...(record.parentAnalysis ? { parentAnalysis: record.parentAnalysis } : {}),
      ...(record.subagentId ? { subagentId: record.subagentId } : {}),
      ...(files?.service
        ? {
            service: {
              url: files.service.url,
              ...(files.service.profile ? { profile: files.service.profile } : {}),
              ...(files.service.id ? { id: files.service.id } : {}),
            },
          }
        : {}),
    };
  }

  private get(id: string): Tracked {
    const tracked = this.tracked.get(id);
    if (!tracked) throw new HostError('Unknown analysis ' + id, 404);
    return tracked;
  }

  async analyses(): Promise<readonly AnalysisSummary[]> {
    for (const t of this.tracked.values()) void this.checkSource(t);
    return [...this.tracked.values()]
      .map((t) => t.summary ?? this.summarize(t))
      .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
  }

  private readonly sourceChecks = new Map<string, Promise<void>>();

  /**
   * Converts the log an analysis reads again when it has grown, so the summary counts every
   * action the agent has written so far, analyzed or not.
   */
  private checkSource(t: Tracked, force = false): Promise<void> {
    const session = t.record.session;
    if (!this.library || !session || this.closed) return Promise.resolve();
    const now = Date.now();
    if (!force && now - t.sourceCheckedAt < 5000) return Promise.resolve();
    t.sourceCheckedAt = now;
    let check = this.sourceChecks.get(session);
    if (!check) {
      const before = this.library.get(session)?.conversion?.actions;
      check = this.library
        .refresh(session)
        .then((entry) => {
          if (entry.conversion?.actions === before) return;
          for (const other of this.tracked.values())
            if (other.record.session === session) {
              other.summary = this.summarize(other);
              this.emit({ type: 'analysis', id: other.record.id });
            }
          this.analysesChanged();
        })
        .catch(() => {})
        .finally(() => this.sourceChecks.delete(session));
      this.sourceChecks.set(session, check);
    }
    return check;
  }

  /** Throttled rather than debounced, so a busy analysis cannot hold back the list. */
  private analysesChanged() {
    if (this.listTimer) return;
    this.listTimer = setTimeout(() => {
      this.listTimer = undefined;
      void this.analyses().then((analyses) => this.emit({ type: 'analyses', analyses }));
    }, 150);
  }

  private async changed(t: Tracked) {
    t.signature = '';
    await this.refresh(t);
    this.emit({ type: 'analysis', id: t.record.id });
    if (t.record.parentAnalysis) this.emit({ type: 'analysis', id: t.record.parentAnalysis });
    this.analysesChanged();
  }

  private async poll(): Promise<void> {
    if (this.polling || this.closed) return;
    this.polling = true;
    try {
      const now = Date.now();
      if (this.library && now - this.followedAt > (this.options.follow?.pollMs ?? FOLLOW_POLL_MS))
        void this.followUp();
      if (this.library && now - this.registryCheckedAt > 5000) {
        const before = this.tracked.size;
        await this.loadRegistry();
        if (this.tracked.size !== before) this.analysesChanged();
      }
      for (const t of this.tracked.values()) {
        const hot = this.jobs.has(t.record.id) || t.files?.active;
        if (hot) void this.checkSource(t);
        if (!hot && now - t.checkedAt < 5000) continue;
        t.checkedAt = now;
        const paths = analysisPaths(t.record.directory);
        const signature = await signatureOf(
          [
            paths.state,
            paths.goalState,
            paths.lock,
            paths.page,
            paths.presentation,
            join(paths.run, 'batches.json'),
          ],
          paths.run,
        );
        if (signature === t.signature) continue;
        t.signature = signature;
        await this.refresh(t);
        this.emit({ type: 'analysis', id: t.record.id });
        if (t.record.parentAnalysis) this.emit({ type: 'analysis', id: t.record.parentAnalysis });
        this.analysesChanged();
      }
    } catch {
      // Files are replaced while they are read; the next poll sees the settled state.
    } finally {
      this.polling = false;
    }
  }

  /** Rereads every analysis now, for a final update before a viewer closes. */
  async flush(): Promise<void> {
    for (const t of this.tracked.values()) t.checkedAt = 0;
    while (this.polling) await new Promise((r) => setTimeout(r, 20));
    await this.poll();
  }

  private async saveRecord(record: AnalysisRecord) {
    await writeJson(join(this.registry, record.id + '.json'), record);
  }

  private append(t: Tracked, text: string) {
    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    t.log.push(...lines);
    if (t.log.length > LOG_LINES) t.log.splice(0, t.log.length - LOG_LINES);
    void appendFile(join(this.registry, t.record.id + '.log'), text).catch(() => {});
  }

  async startAnalyses(request: StartAnalysesRequest): Promise<readonly AnalysisSummary[]> {
    const library = this.requireLibrary();
    if (!Array.isArray(request?.sessions) || !request.sessions.length)
      throw new HostError('Choose at least one session');
    const entries = request.sessions.map((id) => {
      const entry = typeof id === 'string' ? library.get(id) : undefined;
      if (!entry) throw new HostError('Unknown session ' + String(id), 404);
      const reason = blocked(entry);
      if (reason) throw new HostError(`${entry.title ?? entry.path}: ${reason}`, 409);
      const running = [...this.tracked.values()].some(
        (t) => t.record.session === entry.id && (this.jobs.has(t.record.id) || t.files?.active),
      );
      if (running) throw new HostError(`${entry.title ?? entry.path}: already being analyzed`, 409);
      return entry;
    });
    if (new Set(entries).size !== entries.length)
      throw new HostError('A session is listed more than once', 409);
    const live = request.live === true;
    if (request.language !== undefined && !LANGUAGES.includes(request.language))
      throw new HostError('language must be ' + LANGUAGES.join(' or '));
    if (request.details !== undefined && typeof request.details !== 'boolean')
      throw new HostError('details must be a boolean');
    const limit = request.concurrency;
    const most = MAX_CONCURRENCY.analyses;
    if (limit !== undefined && !(Number.isSafeInteger(limit) && limit >= 1 && limit <= most))
      throw new HostError(`concurrency must be a whole number from 1 to ${most}`);
    const config = await readConfig(this.options.configPath);
    this.limitFrom(config);
    const remote = request.service
      ? await this.serviceFor(config, request.service, live)
      : undefined;
    const chosen = remote ? [] : agentArgs(config, request.agents);
    const language = request.language ?? config.language ?? 'en';
    const details: DetailsSetting = (request.details ?? config.details === 'all') ? 'all' : 'none';
    const started: AnalysisSummary[] = [];
    for (const entry of entries) {
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
      const name = `${stamp}-${slug(entry.title ?? traceName(entry.path))}-${randomBytes(2).toString('hex')}`;
      const directory = join(this.options.workDirectory, 'analyses', name);
      if (remote) {
        await mkdir(directory, { recursive: true });
        await writeBinding(directory, remote);
      }
      const record: AnalysisRecord = {
        id: analysisId(directory),
        directory,
        mode: live ? 'live' : 'complete',
        format: entry.format,
        source: entry.path,
        ...(entry.title ? { title: entry.title } : {}),
        session: entry.id,
        createdAt: new Date().toISOString(),
        origin: 'service',
        ...(chosen.length ? { agentArgs: chosen } : {}),
        language,
        details,
      };
      await this.saveRecord(record);
      await library.linkAnalysis(entry.id, record.id);
      const t = await this.track(record);
      this.enqueue(t, this.arguments(t, live ? 'watch' : 'start'), limit);
      t.summary = this.summarize(t);
      started.push(t.summary);
    }
    if (request.agents && !remote) await writeJson(this.lastUsedPath, request.agents);
    this.analysesChanged();
    return started;
  }

  /** The service and profile analyses start on, once the service answers and offers it. */
  private async serviceFor(
    config: UserConfig,
    choice: NonNullable<StartAnalysesRequest['service']>,
    live: boolean,
  ): Promise<ServiceBinding> {
    if (
      typeof choice !== 'object' ||
      (choice.profile !== undefined && typeof choice.profile !== 'string')
    )
      throw new HostError('service must name the profile to use, if any');
    if (live)
      throw new HostError(
        'The analysis service analyzes complete logs; watch running sessions on this computer',
        409,
      );
    const client = await this.client(config);
    const profiles = await client.profiles().catch((error: unknown) => {
      throw new HostError(error instanceof Error ? error.message : String(error), 409);
    });
    const profile = choice.profile ?? config.service?.profile ?? profiles.default;
    if (!profiles.profiles.some((p) => p.name === profile))
      throw new HostError(`The analysis service offers no profile named ${profile}`, 404);
    return { url: client.url, profile };
  }

  /** A client of the analysis service in the settings, or at `url` with `token`. */
  private async client(config: UserConfig, url?: string, token?: string): Promise<ServiceClient> {
    try {
      return new ServiceClient(await serviceTarget(config, this.options.workDirectory, url, token));
    } catch (error) {
      throw new HostError((error as Error).message);
    }
  }

  async saveServiceSettings(input: ServiceSettingInput): Promise<ConfigView> {
    this.requireLibrary();
    await saveServiceView(this.options.configPath, input);
    this.emit({ type: 'config' });
    return this.config();
  }

  /** Asks the analysis service for its state and profiles, as the form shows it or as saved. */
  async probeService(request: ServiceProbeRequest = {}): Promise<ServiceProbe> {
    this.requireLibrary();
    const config = await readConfig(this.options.configPath);
    const url = request.url?.trim() || undefined;
    let token: string | undefined;
    switch (request.token?.kind) {
      case 'value':
        token = request.token.value.trim() || undefined;
        break;
      case 'env':
        token = process.env[request.token.name];
        if (!token)
          throw new HostError(`The environment variable ${request.token.name} is not set`);
        break;
      case 'none':
        // An empty token still lets a service of this computer lend its own.
        token = undefined;
        break;
    }
    const scratch: UserConfig = { ...config };
    if (request.token?.kind === 'none' && config.service) {
      scratch.service = { ...config.service };
      delete scratch.service.token;
    }
    const client = await this.client(scratch, url, token);
    try {
      const [info, profiles] = await Promise.all([client.info(), client.profiles()]);
      return { url: client.url, panel: client.panel, info, profiles };
    } catch (error) {
      throw new HostError(error instanceof Error ? error.message : String(error), 409);
    }
  }

  /**
   * Starts a complete analysis of a log that is no library session, as the analysis service
   * does with an upload; it waits while others run or the queue is held.
   */
  async startFile(request: {
    readonly format: AgentFormat;
    readonly source: string;
    readonly title: string;
    readonly agents?: AgentChoices;
    readonly language: Language;
    readonly details: DetailsSetting;
  }): Promise<AnalysisSummary> {
    if (this.options.mode === 'viewer')
      throw new HostError('This temporary viewer only shows the running analysis.', 501);
    const config = await readConfig(this.options.configPath);
    this.limitFrom(config);
    const chosen = agentArgs(config, request.agents);
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
    const name = `${stamp}-${slug(request.title)}-${randomBytes(2).toString('hex')}`;
    const directory = join(this.options.workDirectory, 'analyses', name);
    const record: AnalysisRecord = {
      id: analysisId(directory),
      directory,
      mode: 'complete',
      format: request.format,
      source: request.source,
      title: request.title,
      createdAt: new Date().toISOString(),
      origin: 'service',
      ...(chosen.length ? { agentArgs: chosen } : {}),
      language: request.language,
      details: request.details,
    };
    await this.saveRecord(record);
    const t = await this.track(record);
    this.enqueue(t, this.arguments(t, 'start'));
    t.summary = this.summarize(t);
    this.analysesChanged();
    return t.summary;
  }

  /** The analysis as its files say now. */
  async summary(id: string): Promise<AnalysisSummary> {
    const t = this.get(id);
    await this.refresh(t);
    return t.summary!;
  }

  async attach(directory: string): Promise<AnalysisSummary> {
    if (typeof directory !== 'string' || !directory)
      throw new HostError('Expected an analysis directory');
    const resolved = resolve(directory);
    const files = await readAnalysisFiles(resolved);
    if (!files.manifest) throw new HostError('Not an analysis directory: ' + resolved, 404);
    const id = analysisId(resolved);
    this.deleted.delete(id);
    let t = this.tracked.get(id);
    if (!t) {
      const source = files.manifest.sourcePath;
      const entry = source ? this.library?.list().find((e) => e.path === source) : undefined;
      const saved = await readFile(join(this.registry, id + '.json'), 'utf8').then(
        (text) => JSON.parse(text) as AnalysisRecord,
        () => undefined,
      );
      const record: AnalysisRecord = {
        id,
        directory: resolved,
        mode: files.manifest.mode ?? 'complete',
        ...(files.manifest.format ? { format: files.manifest.format } : {}),
        ...(source ? { source } : {}),
        createdAt: saved?.createdAt ?? new Date().toISOString(),
        origin: saved?.origin ?? 'command',
        ...(entry?.title ? { title: entry.title } : saved?.title ? { title: saved.title } : {}),
        ...(entry ? { session: entry.id } : saved?.session ? { session: saved.session } : {}),
      };
      await this.saveRecord(record).catch(() => {});
      if (entry) await this.library?.linkAnalysis(entry.id, id);
      t = await this.track(record);
      if (this.options.mode === 'viewer') this.focus ??= id;
      this.analysesChanged();
    } else await this.changed(t);
    await this.attachBundledSubagents(id, resolved);
    return t.summary!;
  }

  /** Tracks any pre-existing `<directory>/subagents/<subId>` analyses bundled alongside an analysis. */
  private async attachBundledSubagents(parentId: string, directory: string): Promise<void> {
    const subRoot = join(directory, 'subagents');
    const names = await readdir(subRoot, { withFileTypes: true }).catch(() => []);
    let added = false;
    for (const entry of names) {
      if (!entry.isDirectory()) continue;
      try {
        const childDir = resolve(subRoot, entry.name);
        const files = await readAnalysisFiles(childDir);
        if (!files.manifest) continue;
        const childId = analysisId(childDir);
        if (this.tracked.has(childId)) continue;
        const record: AnalysisRecord = {
          id: childId,
          directory: childDir,
          mode: files.manifest.mode ?? 'complete',
          ...(files.manifest.format ? { format: files.manifest.format } : {}),
          ...(files.manifest.sourcePath ? { source: files.manifest.sourcePath } : {}),
          createdAt: new Date().toISOString(),
          origin: 'command',
          parentAnalysis: parentId,
          subagentId: entry.name,
        };
        await this.saveRecord(record).catch(() => {});
        await this.track(record);
        added = true;
      } catch {
        // Ignore unreadable or incomplete bundled subagent folders.
      }
    }
    if (added) this.analysesChanged();
  }

  /**
   * Arguments of `tracemetis analyze` for a new run, a resume, finishing a live one, or
   * writing detail cards of a finished tree. Watching a started analysis resumes it live,
   * also when it was a complete one.
   */
  private arguments(
    t: Tracked,
    step: 'start' | 'watch' | 'resume' | 'finish' | 'details',
  ): string[] {
    const { record, files } = t;
    const format = files?.manifest?.format ?? record.format;
    const source = files?.manifest?.sourcePath ?? record.source;
    if (!format || !source) throw new HostError('The analysis does not record its source log', 409);
    const args = [format, source, '--out', record.directory];
    const first = [
      ...args,
      ...(record.agentArgs ?? []),
      ...(record.language ? ['--language', record.language] : []),
      ...(record.details === 'none'
        ? ['--no-details']
        : record.details === 'all'
          ? ['--details', 'all']
          : []),
    ];
    if (step === 'start') return first;
    if (step === 'watch' && !files?.manifest) return [...first, '--watch'];
    const manifest = files?.manifest;
    // Resume with the models and inputs the analysis started with, not today's settings.
    const extra: string[] = [];
    for (const [stage, choice] of Object.entries(manifest?.agents ?? {})) {
      if (choice === null && stage === 'organize') extra.push('--no-reorg');
      if (!choice) continue;
      extra.push(`--${stage}-agent`, choice.client);
      // The resume check catches edits to the provider's address since.
      if (choice.provider) extra.push(`--${stage}-provider`, choice.provider);
      if (choice.model !== undefined) extra.push(`--${stage}-model`, choice.model);
      if (choice.effort) extra.push(`--${stage}-effort`, choice.effort);
    }
    const names = Object.keys(manifest?.inputHashes ?? {});
    if (names.some((n) => n.startsWith('inputs/standards/')))
      extra.push('--standards-dir', join(record.directory, 'inputs/standards'));
    for (const name of names)
      if (name.startsWith('inputs/materials/'))
        extra.push('--material', join(record.directory, name));
    const resume = files?.manifest ? ['--resume'] : [];
    if (step === 'finish') return [...args, ...resume, ...extra, '--finish'];
    if (step === 'details') return [...args, ...resume, ...extra, '--details-only'];
    const live = step === 'watch' || t.summary?.mode === 'live';
    return [...args, ...resume, ...extra, ...(live ? ['--watch'] : [])];
  }

  private enqueue(t: Tracked, args: readonly string[], limit?: number, attach = false) {
    const job: Job = {
      id: t.record.id,
      args,
      live: args.includes('--watch'),
      remote: !!t.files?.service,
      attach,
      details: args.includes('--details-only'),
      ...(limit === undefined ? {} : { limit }),
      controller: new AbortController(),
      state: 'queued',
    };
    this.jobs.set(job.id, job);
    this.queue.push(job);
    this.pump();
  }

  /**
   * Follows again the analyses an earlier run of this app left on the analysis service, which
   * may have gone on there; none is started or resumed.
   */
  private reattach() {
    for (const t of this.tracked.values()) {
      const { files, record } = t;
      if (!files?.service?.id || files.active || this.jobs.has(record.id)) continue;
      const status = files.state?.status;
      const unfinished = files.manifest
        ? status === 'running' || status === 'watching'
        : !record.error;
      if (!unfinished) continue;
      try {
        this.enqueue(t, this.arguments(t, files.manifest ? 'resume' : 'start'), undefined, true);
      } catch {
        // Without its source log it cannot be followed; it shows as stopped.
      }
    }
  }

  /** A raised limit starts queued analyses at once. */
  private limitFrom(config: UserConfig | undefined) {
    if (!config) return;
    this.analysisLimit = concurrencyOf(config).analyses;
    this.pump();
  }

  /** While held, analyses that wait do not start; those running go on. */
  hold(held: boolean): void {
    this.held = held;
    this.pump();
  }

  private pump() {
    if (this.closed || this.held) return;
    const busy = () =>
      [...this.jobs.values()].filter((j) => j.state === 'running' && !j.live && !j.remote).length;
    for (let i = 0; i < this.queue.length;) {
      const job = this.queue[i]!;
      if (!job.live && !job.remote && busy() >= (job.limit ?? this.analysisLimit)) {
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      this.start(job);
    }
  }

  private start(job: Job) {
    const t = this.get(job.id);
    job.state = 'running';
    this.append(t, `$ tracemetis analyze ${job.args.join(' ')}\n`);
    const output: CliOutput = {
      stdout: (s) => this.append(t, s),
      stderr: (s) => this.append(t, s),
    };
    const binding = t.files?.service;
    const run: AnalysisRunner = binding
      ? (_args, out, host) => this.runRemote(t, binding, job, out, host.signal)
      : (this.options.runAnalysis ??
        ((args, out, host) => import('./analysis.js').then((m) => m.runAnalysis(args, out, host))));
    delete t.lastError;
    const task = (async () => {
      let code = 1;
      try {
        const configuration = await readConfig(this.options.configPath);
        code = await run(job.args, output, { signal: job.controller.signal, configuration });
        this.append(t, `Finished with exit code ${code}\n`);
      } catch (error) {
        this.append(
          t,
          'TraceMetis: ' + (error instanceof Error ? error.message : String(error)) + '\n',
        );
      } finally {
        this.jobs.delete(job.id);
        const error =
          code !== 0 && code !== 130
            ? (t.log.findLast((line) => line.startsWith('TraceMetis: '))?.slice(12) ??
              `The analysis stopped with exit code ${code}; see its log.`)
            : undefined;
        if (error) t.lastError = error;
        // What follows this run starts before the analysis is shown as ended.
        if (!this.closed) job.then?.();
        if (error && !(await readAnalysisFiles(t.record.directory)).manifest) {
          t.record = { ...t.record, error };
          await this.saveRecord(t.record).catch(() => {});
        }
        await this.changed(t).catch(() => {});
        if (!this.closed) this.pump();
      }
    })();
    this.running.add(task);
    void task.finally(() => this.running.delete(task));
    void this.changed(t).catch(() => {});
  }

  /**
   * Runs a job of an analysis on the analysis service it names: the service runs it, and its
   * files are copied to the analysis directory, where the pages read them as from a local run.
   * Closing this app leaves the analysis running there; the next start follows it again.
   */
  private async runRemote(
    t: Tracked,
    binding: ServiceBinding,
    job: Job,
    output: CliOutput,
    signal: AbortSignal,
  ): Promise<number> {
    const { format, source } = t.record;
    if (!format || !source) throw new Error('The analysis does not record its source log');
    const config = await readConfig(this.options.configPath);
    const client = new ServiceClient(
      await serviceTarget(config, this.options.workDirectory, binding.url),
    );
    const targets = job.args.filter((_, i) => job.args[i - 1] === '--details');
    return runRemote(
      {
        client,
        directory: t.record.directory,
        source,
        format,
        step: job.attach
          ? 'attach'
          : job.details
            ? 'details'
            : job.args.includes('--resume')
              ? 'resume'
              : 'start',
        ...(job.details
          ? { targets: !targets.length || targets.includes('all') ? 'all' : targets }
          : {}),
        submit: {
          ...(binding.profile ? { profile: binding.profile } : {}),
          ...((t.summary?.title ?? t.record.title)
            ? { title: (t.summary?.title ?? t.record.title)!.replace(/\s+/g, ' ').slice(0, 200) }
            : {}),
          ...(t.record.language ? { language: t.record.language } : {}),
          ...(t.record.details ? { details: t.record.details === 'all' } : {}),
        },
        ...(this.options.pollMs ? { pollMs: Math.max(this.options.pollMs, 100) } : {}),
        detached: () => this.closed,
      },
      output,
      signal,
    );
  }

  async control(id: string, action: AnalysisControl): Promise<AnalysisSummary> {
    const t = this.get(id);
    const job = this.jobs.get(id);
    if (this.options.mode === 'viewer')
      throw new HostError('Use the terminal that runs this analysis; Ctrl+C stops it.', 501);
    const foreign = !job && t.files?.active;
    if (foreign && action !== 'resume')
      throw new HostError(
        'Another TraceMetis command runs this analysis; stop it in its terminal with Ctrl+C.',
        409,
      );
    switch (action) {
      case 'cancel':
        if (!job) throw new HostError('The analysis is not running', 409);
        if (job.details) {
          delete t.moreDetails;
          delete job.then;
        }
        if (job.state === 'queued') {
          this.queue.splice(this.queue.indexOf(job), 1);
          this.jobs.delete(id);
        } else job.controller.abort();
        break;
      case 'resume':
        if (job || foreign) throw new HostError('The analysis is already running', 409);
        if (t.summary?.state === 'complete') {
          // Continue a complete analysis with what its agent has written since. The service's
          // uploads are replaced by their clients, which know whether they grew.
          await this.checkSource(t, true);
          const summary = this.summarize(t);
          if (
            this.options.mode !== 'api' &&
            (summary.sourceActions ?? 0) <= summary.analyzedActions
          )
            throw new HostError('The analysis is complete and its log has no new actions', 409);
          this.enqueue(t, this.arguments(t, summary.mode === 'live' ? 'finish' : 'resume'));
          break;
        }
        this.enqueue(
          t,
          this.arguments(
            t,
            t.files?.manifest ? 'resume' : t.record.mode === 'live' ? 'watch' : 'start',
          ),
        );
        break;
      case 'watch': {
        if (job || foreign) throw new HostError('The analysis is already running', 409);
        if (t.files?.service)
          throw new HostError(
            'The analysis service analyzes complete logs; continue this analysis instead',
            409,
          );
        if (!t.files?.manifest)
          throw new HostError('The analysis never started; start a new one instead', 409);
        const session = t.record.session;
        const busy = [...this.tracked.values()].some(
          (o) =>
            o !== t &&
            session !== undefined &&
            o.record.session === session &&
            (this.jobs.has(o.record.id) || o.files?.active),
        );
        if (busy) throw new HostError('Another analysis of this session is running', 409);
        // Keep the tree and go on live: new batches as the agent writes, Finish to complete it.
        if (t.record.mode !== 'live') {
          t.record = { ...t.record, mode: 'live' };
          await this.saveRecord(t.record).catch(() => {});
        }
        this.enqueue(t, this.arguments(t, 'watch'));
        break;
      }
      case 'finish':
        if ((t.files?.manifest?.mode ?? t.record.mode) !== 'live')
          throw new HostError('Only live analyses are finished by hand', 409);
        if (t.summary?.state === 'complete') throw new HostError('The analysis is complete', 409);
        if (job?.state === 'running') {
          // Stop watching first; the watcher saves its progress before the final pass.
          job.then = () => this.enqueue(t, this.arguments(t, 'finish'));
          job.controller.abort();
        } else {
          if (job) {
            this.queue.splice(this.queue.indexOf(job), 1);
            this.jobs.delete(id);
          }
          this.enqueue(t, this.arguments(t, t.files?.manifest ? 'finish' : 'start'));
        }
        break;
      default:
        throw new HostError('Unknown action ' + String(action));
    }
    await this.changed(t);
    return t.summary!;
  }

  async requestDetails(id: string, request: DetailRequest): Promise<AnalysisSummary> {
    const t = this.get(id);
    if (this.options.mode === 'viewer')
      throw new HostError(
        'Ask for detail cards in the TraceMetis service, or run tracemetis analyze --resume --details-only.',
        501,
      );
    const job = this.jobs.get(id);
    if (job ? !job.details : t.files?.active)
      throw new HostError('The analysis is running; ask for detail cards once it has stopped', 409);
    if (!treeFinished(t.files))
      throw new HostError(
        'Detail cards need a finished tree; continue or finish the analysis first',
        409,
      );
    const targets = request?.targets;
    let ids: string[];
    if (targets === 'all') ids = ['all'];
    else if (Array.isArray(targets) && targets.length) {
      const last = (await t.reader.read(false)).frames.at(-1)?.snapshot;
      const known = new Set([
        ...(last?.goals ?? []).map((g) => g.id),
        ...(last?.constraints ?? []).map((c) => c.id),
      ]);
      const unknown = targets.find((target) => typeof target !== 'string' || !known.has(target));
      if (unknown !== undefined)
        throw new HostError('Unknown block ' + String(unknown) + ' in the latest tree', 404);
      ids = [...new Set(targets)];
    } else throw new HostError('Expected "all" or a list of goal and constraint IDs');
    if (job) {
      // The run in progress keeps its cards to itself; the next one writes the rest.
      const writing = job.args.filter((_, i) => job.args[i - 1] === '--details');
      const more = writing.includes('all') ? [] : ids.filter((x) => !writing.includes(x));
      const queued = t.moreDetails;
      if (more.length)
        t.moreDetails =
          more.includes('all') || queued === 'all'
            ? 'all'
            : [...new Set([...(queued ?? []), ...more])];
      if (t.moreDetails) job.then ??= () => this.writeDetails(t);
    } else this.writeDetails(t, ids);
    await this.changed(t);
    return t.summary!;
  }

  /** Writes the detail cards of `ids`, else those asked for while the last run wrote others. */
  private writeDetails(t: Tracked, ids = t.moreDetails) {
    delete t.moreDetails;
    if (!ids || this.closed) return;
    this.enqueue(t, [
      ...this.arguments(t, 'details'),
      ...(ids === 'all' ? ['all'] : ids).flatMap((target) => ['--details', target]),
    ]);
  }

  async cleanUp(request: CleanUpRequest): Promise<CleanUpResult> {
    if (this.options.mode === 'viewer')
      throw new HostError('Clean up in the TraceMetis service', 501);
    const library = this.requireLibrary();
    if (!Number.isSafeInteger(request.days) || request.days < 0)
      throw new HostError('days must be a whole number of at least 0');
    const dryRun = !!request.dryRun;
    const before = Date.now() - request.days * 24 * 60 * 60 * 1000;
    const old = new Set(library.olderThan(before).map((entry) => entry.id));
    const freed = await library.cleanUp({
      before,
      cache: request.cache,
      mirrors: request.mirrors,
      dryRun,
    });
    let analyses = 0,
      analysisBytes = 0,
      running = 0;
    if (request.analyses) {
      const handled = new Set<string>();
      for (const t of [...this.tracked.values()]) {
        if (!t.record.session || !old.has(t.record.session) || handled.has(t.record.id)) continue;
        const family = [t, ...this.collectDescendants(t.record.id)];
        for (const item of family) handled.add(item.record.id);
        if (family.some((item) => this.jobs.has(item.record.id) || item.files?.active)) {
          running++;
          continue;
        }
        for (const item of family)
          if (this.stored(item.record.directory))
            analysisBytes += await diskSize(item.record.directory);
        analyses += family.length;
        if (!dryRun && this.tracked.has(t.record.id)) await this.deleteAnalysis(t.record.id);
      }
    }
    return { dryRun, ...freed, analyses, analysisBytes, running };
  }

  async deleteAnalysis(id: string): Promise<DeletedAnalysis> {
    const t = this.get(id);
    if (this.options.mode === 'viewer')
      throw new HostError('Delete analyses in the TraceMetis service', 501);
    const descendants = this.collectDescendants(id);
    for (const item of [t, ...descendants]) {
      if (this.jobs.has(item.record.id) || item.files?.active)
        throw new HostError('The analysis is running; stop it before deleting it', 409);
    }
    for (const child of descendants.reverse()) await this.removeTracked(child);
    const parentId = t.record.parentAnalysis;
    const removedFiles = await this.removeTracked(t);
    this.emit({ type: 'analysis', id });
    if (parentId && this.tracked.has(parentId)) this.emit({ type: 'analysis', id: parentId });
    this.analysesChanged();
    return { id, removedFiles };
  }

  private collectDescendants(rootId: string): Tracked[] {
    const out: Tracked[] = [];
    const seen = new Set<string>([rootId]);
    const visit = (parentId: string) => {
      for (const candidate of this.tracked.values()) {
        if (candidate.record.parentAnalysis !== parentId || seen.has(candidate.record.id)) continue;
        seen.add(candidate.record.id);
        out.push(candidate);
        visit(candidate.record.id);
      }
    };
    visit(rootId);
    return out;
  }

  private async removeTracked(t: Tracked): Promise<boolean> {
    const { id, directory, session } = t.record;
    const binding = t.files?.service;
    if (binding?.id) {
      const remote = binding.id;
      // The service keeps it when it cannot be told; its control panel can delete it.
      void readConfig(this.options.configPath)
        .then((config) => this.client(config, binding.url))
        .then((client) => client.remove(remote))
        .catch(() => {});
    }
    const removedFiles = this.stored(directory);
    // Files first: when they cannot all be removed, the analysis stays listed to try again.
    if (removedFiles) await rm(directory, { recursive: true, force: true });
    this.deleted.add(id);
    await rm(join(this.registry, id + '.json'), { force: true });
    await rm(join(this.registry, id + '.log'), { force: true }).catch(() => {});
    this.tracked.delete(id);
    if (session) await this.library?.unlinkAnalysis(session, id);
    return removedFiles;
  }

  private async presentation(t: Tracked, snapshot: GoalSnapshot): Promise<PresentationState> {
    const { directory } = t.record;
    const paths = analysisPaths(directory);
    const version = (path: string) =>
      stat(path).then(
        (info) => `${info.mtimeMs}:${info.size}`,
        () => '',
      );
    const key = [
      snapshot.revision,
      // The manifest lists the detail cards asked for.
      await version(paths.manifest),
      await version(paths.presentation),
      await version(join(paths.presentationRun, 'display.presentation.json')),
      await acceptedCards(directory),
    ].join('|');
    if (t.presentation?.key === key) return t.presentation.value;
    const value = await readPresentation(directory, snapshot, await t.reader.latestInput());
    t.presentation = { key, value };
    return value;
  }

  private findChildAnalysis(parentId: string, subagentId: string): Tracked | undefined {
    for (const candidate of this.tracked.values())
      if (
        candidate.record.parentAnalysis === parentId &&
        candidate.record.subagentId === subagentId
      )
        return candidate;
    return undefined;
  }

  private async resolvedSubagents(
    t: Tracked,
    actions: readonly Action[],
    events: readonly TraceEvent[],
  ): Promise<readonly ResolvedSubagent[]> {
    const format = t.files?.manifest?.format ?? t.record.format;
    const source = t.record.source ?? t.files?.manifest?.sourcePath;
    const codexChildren =
      format === 'codex'
        ? (this.library?.list() ?? []).filter((e) => e.format === 'codex' && !!e.parentSession)
        : [];
    const key = `${actions.length}:${events.length}:${format ?? ''}:${source ?? ''}:${codexChildren.length}`;
    if (t.subagentCache?.key === key) return t.subagentCache.resolved;
    try {
      const extracted = extractSubagents(actions, events);
      if (!extracted.length || !format) {
        t.subagentCache = { key, resolved: extracted };
        return extracted;
      }
      const parentNativeId = actions[0]?.sessionId.includes(':')
        ? actions[0]!.sessionId.slice(actions[0]!.sessionId.indexOf(':') + 1)
        : undefined;
      const resolved = await resolveSubagentLogs(format, source, extracted, {
        parentNativeSessionId: parentNativeId,
        candidateChildPaths: codexChildren.map((e) => e.path),
      });
      t.subagentCache = { key, resolved };
      return resolved;
    } catch {
      t.subagentCache = { key, resolved: [] };
      return [];
    }
  }

  private subagentSummaries(t: Tracked, resolved: readonly ResolvedSubagent[]): SubagentSummary[] {
    return resolved.map((sa): SubagentSummary => {
      const child = this.findChildAnalysis(t.record.id, sa.id);
      const childSummary = child ? (child.summary ?? this.summarize(child)) : undefined;
      const knownActions =
        t.subagentCounts?.get(sa.id) ??
        sa.child?.actions ??
        (childSummary && childSummary.observedActions > 0
          ? childSummary.observedActions
          : undefined);
      const stats =
        sa.usage || knownActions !== undefined
          ? {
              ...(knownActions !== undefined ? { actions: knownActions } : {}),
              ...(sa.usage?.toolUses !== undefined ? { toolUses: sa.usage.toolUses } : {}),
              ...(sa.usage?.totalTokens !== undefined ? { totalTokens: sa.usage.totalTokens } : {}),
              ...(sa.usage?.durationMs !== undefined ? { durationMs: sa.usage.durationMs } : {}),
            }
          : undefined;
      return {
        id: sa.id,
        actionIndex: sa.actionIndex,
        ...(sa.reportActionIndex !== undefined ? { reportActionIndex: sa.reportActionIndex } : {}),
        ...(sa.agentType ? { agentType: sa.agentType } : {}),
        description: sa.description,
        ...(sa.nativeAgentId ? { nativeAgentId: sa.nativeAgentId } : {}),
        ...(sa.model ? { model: sa.model } : {}),
        status: sa.status,
        ...(sa.prompt ? { prompt: sa.prompt } : {}),
        ...(sa.report ? { report: sa.report } : {}),
        ...(stats && Object.keys(stats).length ? { stats } : {}),
        ...(sa.child?.path ? { hasTrace: true } : {}),
        ...(childSummary
          ? {
              analysis: {
                id: childSummary.id,
                state: childSummary.state,
                ...(childSummary.phase ? { phase: childSummary.phase } : {}),
                batches: childSummary.batches,
                goals: childSummary.goals,
                analyzedActions: childSummary.analyzedActions,
                observedActions: childSummary.observedActions,
                ...(childSummary.analyzing ? { analyzing: childSummary.analyzing } : {}),
                ...(childSummary.error ? { error: childSummary.error } : {}),
              },
            }
          : {}),
      };
    });
  }

  async analysis(id: string): Promise<AnalysisSnapshot> {
    const t = this.get(id);
    // Frames are read now, so the summary must not lag behind them until the next poll.
    await this.refresh(t);
    void this.checkSource(t, true);
    const progress = await t.reader.read(false);
    const input = await t.reader.latestInput();
    const last = progress.frames.at(-1);
    let shown: PresentationState = last
      ? await this.presentation(t, last.snapshot)
      : { pending: [], skipped: [] };
    // Cards this service writes now or next count as pending before the run records them.
    const job = this.jobs.get(id);
    const writing = [
      ...(job?.details ? job.args.filter((_, i) => job.args[i - 1] === '--details') : []),
      ...(t.moreDetails === 'all' ? ['all'] : (t.moreDetails ?? [])),
    ];
    if (last && writing.length) {
      const asked = writing.includes('all') ? () => true : wantsDetail(last.snapshot, writing);
      shown = {
        ...shown,
        pending: [...shown.pending, ...shown.skipped.filter(asked)],
        skipped: shown.skipped.filter((id) => !asked(id)),
      };
    }
    const resolved = await this.resolvedSubagents(t, progress.actions, input.events);
    const subagents = this.subagentSummaries(t, resolved);
    return {
      summary: t.summary!,
      actions: progress.actions,
      frames: progress.frames,
      ...(shown.presentation ? { presentation: shown.presentation } : {}),
      ...(shown.presentation && shown.pending.length ? { pendingDetails: shown.pending } : {}),
      ...(shown.presentation && shown.skipped.length ? { skippedDetails: shown.skipped } : {}),
      ...(subagents.length ? { subagents } : {}),
    };
  }

  async actionDetail(id: string, index: number): Promise<ActionDetail> {
    const { events, actions } = await this.get(id).reader.latestInput();
    return detailOf(actions, events, index);
  }

  private async loadSubagentTrajectory(id: string, subagentId: string) {
    const t = this.get(id);
    const format = t.files?.manifest?.format ?? t.record.format;
    if (!format) throw new HostError('The parent analysis does not record its log format', 409);
    const input = await t.reader.latestInput();
    const resolved = await this.resolvedSubagents(t, input.actions, input.events);
    const sa = resolved.find((item) => item.id === subagentId);
    if (!sa) throw new HostError('Unknown subagent ' + subagentId, 404);
    if (!sa.child?.path)
      throw new HostError('Subagent trajectory log is not available on disk', 404);
    const childFormat = sa.child.format;
    const childPath = sa.child.path;
    const conversion = await convertTrajectory(childFormat, childPath, this.options.workDirectory);
    const actions = conversion.sessions.flatMap((s) => s.actions);
    const events = conversion.sessions.flatMap((s) => s.events);
    t.subagentCounts ??= new Map();
    if (t.subagentCounts.get(sa.id) !== actions.length) {
      t.subagentCounts.set(sa.id, actions.length);
      this.emit({ type: 'analysis', id });
    }
    return { t, format: childFormat, sa, childPath, actions, events };
  }

  async subagentActions(id: string, subagentId: string): Promise<SessionActions> {
    const { t, format, sa, childPath, actions } = await this.loadSubagentTrajectory(id, subagentId);
    const child = this.findChildAnalysis(t.record.id, sa.id);
    const title = sa.agentType ? `[${sa.agentType}] ${sa.description}` : sa.description;
    return {
      session: {
        id: `${id}:${sa.id}`,
        format,
        path: childPath,
        title,
        ...(sa.prompt ? { request: sa.prompt } : {}),
        origin: 'import',
        analyses: child ? [child.record.id] : [],
      },
      actions,
    };
  }

  async subagentActionDetail(id: string, subagentId: string, index: number): Promise<ActionDetail> {
    const { actions, events } = await this.loadSubagentTrajectory(id, subagentId);
    return detailOf(actions, events, index);
  }

  async analyzeSubagent(id: string, subagentId: string): Promise<AnalysisSummary> {
    if (this.options.mode === 'viewer')
      throw new HostError('Analyze subagent logs in the TraceMetis service', 501);
    const t = this.get(id);
    const format = t.files?.manifest?.format ?? t.record.format;
    if (!format) throw new HostError('The parent analysis does not record its log format', 409);
    const input = await t.reader.latestInput();
    const resolved = await this.resolvedSubagents(t, input.actions, input.events);
    const sa = resolved.find((item) => item.id === subagentId);
    if (!sa) throw new HostError('Unknown subagent ' + subagentId, 404);
    if (!sa.child?.path)
      throw new HostError('Subagent trajectory log is not available on disk', 404);

    const existing = this.findChildAnalysis(id, sa.id);
    if (existing) {
      const summary = existing.summary ?? this.summarize(existing);
      if (
        summary.state === 'queued' ||
        summary.state === 'running' ||
        summary.state === 'watching' ||
        summary.state === 'complete'
      )
        return summary;
      return this.control(existing.record.id, 'resume');
    }

    const config = await readConfig(this.options.configPath);
    const language = t.files?.manifest?.language ?? t.record.language ?? config.language ?? 'en';
    const directory = join(this.options.workDirectory, 'analyses', `sub-${id}-${sa.id}`);
    const title = sa.agentType ? `[${sa.agentType}] ${sa.description}` : sa.description;
    const record: AnalysisRecord = {
      id: analysisId(directory),
      directory,
      mode: 'complete',
      format: sa.child.format,
      source: sa.child.path,
      title,
      createdAt: new Date().toISOString(),
      origin: 'service',
      ...(t.record.origin === 'service' && t.record.agentArgs?.length
        ? { agentArgs: t.record.agentArgs }
        : {}),
      language,
      details: 'none',
      parentAnalysis: id,
      subagentId: sa.id,
    };
    await this.saveRecord(record);
    const child = await this.track(record);
    this.enqueue(child, this.arguments(child, 'start'));
    this.emit({ type: 'analysis', id });
    this.analysesChanged();
    return child.summary!;
  }

  private async collectExportedSubagents(
    target: Tracked,
    visited: Set<string>,
    childAnalyses: AnalysisData[],
  ): Promise<SubagentSummary[]> {
    const input = await target.reader.latestInput();
    const resolved = await this.resolvedSubagents(target, input.actions, input.events);
    const summaries = this.subagentSummaries(target, resolved);
    const exportedSubagents: SubagentSummary[] = [];
    for (const sa of summaries) {
      // Offline pages cannot fetch on-demand traces; keep embedded child analyses when ready.
      const portable: SubagentSummary = {
        id: sa.id,
        actionIndex: sa.actionIndex,
        ...(sa.reportActionIndex !== undefined ? { reportActionIndex: sa.reportActionIndex } : {}),
        ...(sa.agentType ? { agentType: sa.agentType } : {}),
        description: sa.description,
        ...(sa.nativeAgentId ? { nativeAgentId: sa.nativeAgentId } : {}),
        ...(sa.model ? { model: sa.model } : {}),
        status: sa.status,
        ...(sa.prompt ? { prompt: sa.prompt } : {}),
        ...(sa.report ? { report: sa.report } : {}),
        ...(sa.stats ? { stats: sa.stats } : {}),
      };
      const child = sa.analysis ? this.tracked.get(sa.analysis.id) : undefined;
      if (child && sa.analysis && !visited.has(child.record.id)) {
        try {
          const childView = await analysisView(child.record.directory, child.reader);
          visited.add(child.record.id);
          const nested = await this.collectExportedSubagents(child, visited, childAnalyses);
          childAnalyses.push(viewAnalysis(childView, child.summary ?? {}, nested));
          exportedSubagents.push({ ...portable, analysis: sa.analysis });
          continue;
        } catch {
          // Child analysis has no committed batch yet; omit the broken link in static export.
        }
      }
      exportedSubagents.push(portable);
    }
    return exportedSubagents;
  }

  async exportPage(id: string): Promise<{ filename: string; html: string }> {
    const t = this.get(id);
    try {
      const visited = new Set<string>([id]);
      const childAnalyses: AnalysisData[] = [];
      const exportedSubagents = await this.collectExportedSubagents(t, visited, childAnalyses);
      const config = await readConfig(this.options.configPath).catch(() => undefined);
      const html = await renderAnalysisPage(t.record.directory, t.summary ?? {}, t.reader, {
        subagents: exportedSubagents,
        childAnalyses,
        theme: config?.theme,
      });
      return { filename: slug(t.summary?.title ?? t.record.id) + '.html', html };
    } catch (error) {
      throw new HostError(error instanceof Error ? error.message : String(error), 409);
    }
  }

  async log(id: string): Promise<readonly string[]> {
    const t = this.get(id);
    if (t.log.length) return t.log;
    const text = await readFile(join(this.registry, id + '.log'), 'utf8').catch(() => '');
    return text.split('\n').slice(-LOG_LINES);
  }
}

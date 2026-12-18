import type { Action, Presentation, TimelineFrame, TraceEvent } from '@tracemetis/core';
import type { FrameDelta } from './timeline.js';

/** Wire types shared by the local service, the browser app and exported pages. */

export type AgentFormat = 'claude-code' | 'codex' | 'cursor' | 'workbuddy' | 'antigravity' | 'pi';

export const AGENT_NAMES: Readonly<Record<AgentFormat, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  workbuddy: 'WorkBuddy',
  antigravity: 'Antigravity',
  pi: 'Pi',
};
export const AGENT_FORMATS = Object.keys(AGENT_NAMES) as AgentFormat[];

/** Sessions in the library by agent; an agent without sessions is left out. */
export type SessionCounts = Readonly<Partial<Record<AgentFormat, number>>>;

/** A folder or session log that a typed path can continue with. */
export interface PathEntry {
  readonly name: string;
  readonly directory: boolean;
  /** Last change of a file, as an ISO date. */
  readonly modified?: string;
}

/** A host of the user's SSH configuration, whose session logs can be scanned or added. */
export interface SshTarget {
  /** The `Host` alias, as typed after `ssh`. */
  readonly name: string;
  readonly hostname?: string;
  readonly user?: string;
  readonly port?: string;
}

/** Where a session log read over SSH lives; the entry's `path` is its copy on this computer. */
export interface RemoteSource {
  /** The SSH host alias it was read from. */
  readonly target: string;
  /** Its path on that host. */
  readonly path: string;
}

/** What a partly typed path can continue with: folders, then session logs, newest first. */
export interface PathCompletion {
  /** The typed text up to its last slash; an entry completes it as `base + name`. */
  readonly base: string;
  readonly entries: readonly PathEntry[];
  /** More entries matched than are listed. */
  readonly more: boolean;
}

export interface ConversionSummary {
  readonly revision: number;
  /** Native sessions in the file; only single-session files can be analyzed. */
  readonly sessions: number;
  readonly events: number;
  readonly actions: number;
  readonly userMessages: number;
  /** Text characters in the converted events, for the cost estimate. */
  readonly characters: number;
  /** File size when it was converted; a larger file has grown since. */
  readonly sizeBytes: number;
  readonly convertedAt: string;
}

/** One agent session in the local library. */
export interface SessionEntry {
  readonly id: string;
  readonly format: AgentFormat;
  readonly path: string;
  /** The name the agent gave the session, else its first request. */
  readonly title?: string;
  /** The first request, when the title is a name. */
  readonly request?: string;
  readonly directory?: string;
  readonly startedAt?: string;
  readonly updatedAt?: string;
  readonly sizeBytes?: number;
  readonly parentSession?: string;
  readonly origin: 'scan' | 'import';
  /** Read from another computer over SSH; a rescan of that host copies what was appended. */
  readonly remote?: RemoteSource;
  readonly conversion?: ConversionSummary;
  readonly error?: string;
  /** Analyses of this session, newest first. */
  readonly analyses: readonly string[];
  /** Its latest complete analysis continues by itself when the log grows. */
  readonly follow?: boolean;
}

export interface ConsentState {
  /** The user answered the scan question. */
  readonly decided: boolean;
  readonly granted: boolean;
  readonly decidedAt?: string;
}

export interface ScanProgress {
  /** `copying` lists an SSH host's session logs and copies what is new to this computer. */
  readonly state:
    'idle' | 'copying' | 'discovering' | 'converting' | 'done' | 'failed' | 'cancelled';
  /** The SSH host the scan reads; absent for this computer. */
  readonly target?: string;
  /** Logs copied so far while `copying`; absent while the host is still being listed. */
  readonly copy?: {
    readonly files: number;
    readonly total: number;
    readonly bytes: number;
    readonly totalBytes: number;
  };
  readonly found: number;
  readonly converted: number;
  readonly failed: number;
  /** Sessions that need conversion in this scan. */
  readonly pending: number;
  readonly current?: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly error?: string;
}

/** A scan is under way and another cannot start. */
export const scanBusy = (progress: ScanProgress) =>
  progress.state === 'copying' ||
  progress.state === 'discovering' ||
  progress.state === 'converting';

export interface ServiceState {
  readonly version: string;
  /** `viewer` serves only the analyses a command started; the library is unavailable. */
  readonly mode: 'service' | 'viewer';
  readonly workDirectory: string;
  readonly consent: ConsentState;
  readonly scan: ScanProgress;
  /** Directories a scan reads for each agent; empty in viewer mode. */
  readonly scanRoots: Readonly<Partial<Record<AgentFormat, readonly string[]>>>;
  /** Where each agent keeps its sessions, which a scan reads unless its sources are changed. */
  readonly defaultScanRoots: Readonly<Partial<Record<AgentFormat, readonly string[]>>>;
  /** Scanned and added sessions; empty in viewer mode. */
  readonly sessionCounts: SessionCounts;
  /** Analyses on the list, started here or by a command. */
  readonly analysisCount: number;
  /** Viewer mode opens this analysis. */
  readonly focus?: string;
  /** Agent logins and provider reachability; empty in viewer mode. */
  readonly health: readonly HealthEntry[];
  /** The colors the pages use, saved in the configuration file. */
  readonly theme: Theme;
  /** The language of the interface, saved in the configuration file; without it the browser's. */
  readonly uiLanguage?: Language;
  /** The page guides finished or skipped, kept in the work directory for every browser. */
  readonly guidesSeen: readonly GuideId[];
}

/**
 * `ok` passed its last check or model call, `down` failed it, `missing` is not installed,
 * `unknown` could not be told, `checking` is being checked, `installing` is being installed,
 * `signing-in` waits for a browser sign-in.
 */
export type HealthState =
  'ok' | 'down' | 'missing' | 'unknown' | 'checking' | 'installing' | 'signing-in';

/** Whether an agent's CLI or bundled SDK is executable on this host. */
export type RuntimeState = 'ready' | 'missing' | 'installing';

/** How an agent authenticates when no TraceMetis provider is selected. */
export type AuthSource = 'official' | 'local-config' | 'env' | 'none';

export interface HealthTarget {
  readonly kind: 'agent' | 'provider';
  /** Agent client (`claude`, `codex`) or provider name. */
  readonly id: string;
}

export interface HealthEntry extends HealthTarget {
  readonly state: HealthState;
  /** Runtime availability for agent harnesses, independent of native account login. */
  readonly runtime?: RuntimeState;
  /** How native credentials were detected for an agent harness. */
  readonly authSource?: AuthSource;
  /** Where the health probe read its answer from (e.g. `~/.codex/config.toml`). */
  readonly probeSource?: string;
  /** Concrete native default model detected for an agent harness, when known. */
  readonly defaultModel?: string;
  /** Wire protocol of a configured custom model provider, when known. */
  readonly protocol?: string;
  readonly detail?: string;
  readonly checkedAt?: string;
  /** A check asked for it, or a model call of an analysis reported it. */
  readonly source?: 'check' | 'call';
  /** The command that installs a missing agent; the service runs it when asked. */
  readonly install?: string;
  /** The command that signs in to an agent that is not logged in; the service runs it when asked. */
  readonly login?: string;
  /** The sign-in page a running login opened, in case the browser did not show it. */
  readonly signInUrl?: string;
  /** The install or sign-in the service ran for it failed; `detail` says why. */
  readonly failed?: 'install' | 'login';
}

export type AnalysisMode = 'complete' | 'live';

/** Model-driven stages of tree building, in pipeline order. */
export type AnalysisStage = 'label' | 'organize' | 'name' | 'present';

export const STAGE_NAMES: Readonly<Record<AnalysisStage, string>> = {
  label: 'Group actions into goals',
  organize: 'Organize goals',
  name: 'Name goals',
  present: 'Write details',
};

/** The agent and model one stage of an analysis runs on. */
export interface AgentUsage {
  readonly stage: AnalysisStage;
  readonly client: string;
  /** Requested model; absent means the agent's default. */
  readonly model?: string;
  readonly provider?: string;
  readonly effort?: string;
  /** Model the backend reported for its calls, when it differs from or fills in `model`. */
  readonly reportedModel?: string;
}

export type AnalysisState =
  'queued' | 'running' | 'watching' | 'stopped' | 'complete' | 'failed' | 'cancelled';

export interface AnalysisSummary {
  readonly id: string;
  readonly directory: string;
  readonly mode: AnalysisMode;
  readonly state: AnalysisState;
  /** Current or last pipeline phase, such as `goals` or `presentation`. */
  readonly phase?: string;
  readonly format?: AgentFormat;
  readonly source?: string;
  readonly title?: string;
  /** Library entry the analysis was started from. */
  readonly session?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly batches: number;
  readonly goals: number;
  /** Actions committed to the tree. */
  readonly analyzedActions: number;
  /** Actions read from the log so far. */
  readonly observedActions: number;
  /**
   * Actions in the source log now, read or not, when the service tracks the log. More than
   * `analyzedActions` on a complete analysis means it can continue with the new ones.
   */
  readonly sourceActions?: number;
  /** Actions of the batch the model is working on, and which stage of the batch it is in. */
  readonly analyzing?: {
    readonly from: number;
    readonly to: number;
    readonly stage?: 'label' | 'organize' | 'name';
  };
  /** Detail cards written so far while the presentation phase runs. */
  readonly details?: { readonly done: number; readonly total: number; readonly failed: number };
  /** Agents and models of the stages this analysis runs. */
  readonly agents?: readonly AgentUsage[];
  /** Language of its reader text; absent when the analysis did not record one. */
  readonly language?: Language;
  /** This service process runs it and can stop it. */
  readonly managed: boolean;
  /**
   * Its tree is finished and nothing runs it, or a run of this service writes its detail cards,
   * so cards can be asked for now; those asked for while others are written come next.
   */
  readonly canRequestDetails?: boolean;
  /** Its files are in the work directory, so deleting it removes them too. */
  readonly stored?: boolean;
  readonly error?: string;
  /** Exported page of a complete analysis. */
  readonly page?: string;
  /** Parent analysis ID when this run analyzes a delegated subagent. */
  readonly parentAnalysis?: string;
  /** Subagent ID (`sa-N`) within `parentAnalysis`. */
  readonly subagentId?: string;
}

export interface SubagentAnalysisInfo {
  readonly id: string;
  readonly state: AnalysisState;
  readonly phase?: string;
  readonly batches: number;
  readonly goals: number;
  readonly analyzedActions: number;
  readonly observedActions: number;
  readonly analyzing?: {
    readonly from: number;
    readonly to: number;
    readonly stage?: 'label' | 'organize' | 'name';
  };
  readonly error?: string;
}

export interface SubagentSummary {
  /** Stable identifier within the parent analysis (`sa-1`, `sa-2`, ...). */
  readonly id: string;
  /** 1-based action index in the parent session where the subagent was dispatched. */
  readonly actionIndex: number;
  /** 1-based action index where an async subagent reported back, when distinct from `actionIndex`. */
  readonly reportActionIndex?: number;
  /** Subagent role / type (`Explore`, `general-purpose`, `worker`, `browser-use`, ...). */
  readonly agentType?: string;
  /** Short human-readable task title. */
  readonly description: string;
  /** Native subagent/thread/agent ID from the log when available. */
  readonly nativeAgentId?: string;
  readonly model?: string;
  readonly status: 'completed' | 'failed' | 'running';
  /** Full prompt / task instructions sent to the subagent. */
  readonly prompt?: string;
  /** Final report returned by the subagent to the parent agent (trailer stripped). */
  readonly report?: string;
  /** Execution metrics from `<usage>`, `toolUseResult`, or converted child actions. */
  readonly stats?: {
    readonly actions?: number;
    readonly toolUses?: number;
    readonly totalTokens?: number;
    readonly durationMs?: number;
  };
  /** True when the child subagent's own `.jsonl` trajectory is available on disk to inspect/analyze. */
  readonly hasTrace?: boolean;
  /** Linked child goal-tree analysis, when started or completed. */
  readonly analysis?: SubagentAnalysisInfo;
}

/** Everything the viewer needs for one analysis; static pages embed it. */
export interface AnalysisData {
  readonly summary: AnalysisSummary;
  readonly actions: readonly Action[];
  /** Encoded relative to the previous frame; see `decodeFrames`. */
  readonly frames: readonly FrameDelta[];
  readonly presentation?: Presentation;
  readonly pendingDetails?: readonly string[];
  readonly skippedDetails?: readonly string[];
  readonly subagents?: readonly SubagentSummary[];
  /** Static pages embed events; the service returns them per action. */
  readonly events?: readonly TraceEvent[];
}

/** Decoded form held by hosts and the browser. */
export interface AnalysisSnapshot {
  readonly summary: AnalysisSummary;
  readonly actions: readonly Action[];
  readonly frames: readonly TimelineFrame[];
  readonly presentation?: Presentation;
  /** Targets whose detail card is asked for and not written yet. */
  readonly pendingDetails?: readonly string[];
  /** Targets without a detail card that the analysis has not asked for. */
  readonly skippedDetails?: readonly string[];
  readonly subagents?: readonly SubagentSummary[];
}

export interface ActionDetail {
  readonly index: number;
  readonly action: Action;
  readonly events: readonly TraceEvent[];
}

/** The actions converted from a library session's log, readable before any analysis. */
export interface SessionActions {
  readonly session: SessionEntry;
  /** In log order; files that hold several sessions list them one after another. */
  readonly actions: readonly Action[];
}

export interface StartAnalysesRequest {
  readonly sessions: readonly string[];
  /** Follow growing logs instead of analyzing a fixed copy. */
  readonly live?: boolean;
  /** Agents and models for these analyses instead of the saved settings. */
  readonly agents?: AgentChoices;
  /** Language of the names, conclusions and detail cards; the saved default when omitted. */
  readonly language?: Language;
  /**
   * Write every block's detail card once the tree is finished; false writes them only when
   * asked for. The saved default when omitted.
   */
  readonly details?: boolean;
  /** Complete analyses that may run at once while these start; the saved number when omitted. */
  readonly concurrency?: number;
}

/**
 * Detail cards to write for a finished tree: `all` for every block, also in later batches, or
 * the goal and constraint IDs of some blocks, of which only those are written. Cards asked for
 * before are kept.
 */
export interface DetailRequest {
  readonly targets: 'all' | readonly string[];
}

/** An agent and model that analyses run some stages on. */
export interface AgentTarget {
  readonly client: string;
  readonly provider?: string;
  /** Absent: the agent's own default model. */
  readonly model?: string;
  /** In pipeline order. */
  readonly stages: readonly AnalysisStage[];
}

/** How an agent and model answered a short message. */
export interface AgentTestOutcome {
  readonly ok: boolean;
  /** The start of the answer. */
  readonly reply?: string;
  /** The model the backend reported, when it differs from or fills in the requested one. */
  readonly reportedModel?: string;
  readonly elapsedMs: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly error?: string;
}

export interface AgentTestEntry extends AgentTarget {
  /** Absent in a dry run. */
  readonly outcome?: AgentTestOutcome;
}

/**
 * Sends a short message to each distinct agent and model of the stages, to see that they
 * answer: those of `agents` over the saved settings, else of the saved settings. `dryRun` only
 * lists them.
 */
export interface AgentTestRequest {
  readonly agents?: AgentChoices;
  readonly dryRun?: boolean;
}

export interface AgentTestResult {
  readonly dryRun: boolean;
  readonly entries: readonly AgentTestEntry[];
}

/** An analysis taken off the list; `removedFiles` is false when its files were kept. */
export interface DeletedAnalysis {
  readonly id: string;
  readonly removedFiles: boolean;
}

/** Languages the reader text of an analysis is written in. */
export type Language = 'en' | 'zh';

/** Whether new analyses write every block's detail card (`all`) or only those asked for (`none`). */
export type DetailsSetting = 'all' | 'none';

/** The colors of the pages: `auto` follows the system. */
export type Theme = 'auto' | 'light' | 'dark';

/** The pages whose important controls a guide walks through on the first visit. */
export const GUIDES = ['home', 'sessions', 'analyses'] as const;
export type GuideId = (typeof GUIDES)[number];

/** Where an offline page keeps the theme its reader picked; it wins over the embedded one. */
export const OFFLINE_THEME_KEY = 'tracemetis.theme';

/** `watch` resumes a started analysis live, keeping its tree, also when it was complete. */
export type AnalysisControl = 'cancel' | 'resume' | 'finish' | 'watch';

/** Messages on `/api/events`. */
export type ServiceEvent =
  | { readonly type: 'state'; readonly state: ServiceState }
  | { readonly type: 'sessions'; readonly counts: SessionCounts }
  | { readonly type: 'scan'; readonly scan: ScanProgress }
  | { readonly type: 'analyses'; readonly analyses: readonly AnalysisSummary[] }
  | { readonly type: 'config' }
  | { readonly type: 'health'; readonly health: readonly HealthEntry[] };

/** Messages on `/api/analyses/:id/stream`. */
export type AnalysisEvent =
  | { readonly type: 'init'; readonly data: AnalysisData }
  /** Keep the first `from` frames, then append. A replaced final batch resends from its index. */
  | { readonly type: 'frames'; readonly from: number; readonly frames: readonly FrameDelta[] }
  | { readonly type: 'actions'; readonly from: number; readonly actions: readonly Action[] }
  | { readonly type: 'summary'; readonly summary: AnalysisSummary }
  | {
      readonly type: 'presentation';
      readonly presentation: Presentation;
      readonly pendingDetails?: readonly string[];
      readonly skippedDetails?: readonly string[];
    }
  | { readonly type: 'subagents'; readonly subagents: readonly SubagentSummary[] };

/* Configuration editor. API keys never leave the host; the browser sees only how they are set. */

export type ApiKeyView =
  | { readonly kind: 'none' }
  | { readonly kind: 'env'; readonly name: string; readonly present: boolean }
  | { readonly kind: 'stored'; readonly hint: string };

export type ApiKeyInput =
  | { readonly kind: 'none' }
  | { readonly kind: 'env'; readonly name: string }
  /** Leave the stored key unchanged. */
  | { readonly kind: 'keep' }
  | { readonly kind: 'value'; readonly value: string };

export interface ProviderView {
  readonly name: string;
  readonly protocol?: string;
  readonly baseURL?: string;
  readonly apiKey: ApiKeyView;
}

/**
 * An agent, the provider and model it runs, and its thinking effort. A provider and model go
 * together: a model without a provider is served by the agent's own login, and a setting that
 * picks another agent does not take it from the settings below.
 */
export interface AgentSetting {
  readonly client?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string;
}

export interface ConfigOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export interface ConfigIssue {
  /** `agents`, `agent.<field>`, `stages.<stage>.<field>` or `providers.<name>[.<field>]`. */
  readonly field: string;
  readonly message: string;
}

/** An agent and model for every stage; empty fields fall back to the saved settings. */
export interface AgentChoices {
  /** Default for every stage. */
  readonly agent: AgentSetting;
  readonly stages: Readonly<Partial<Record<AnalysisStage, AgentSetting>>>;
}

/** What the start dialog proposes: the choices of the last start, or the saved settings. */
export type Prefill = 'last' | 'settings';

/** `goals` limits each caller of a goal batch; `presentation` one detail-card run. */
export type BudgetName = 'goals' | 'presentation';
export type BudgetField =
  | 'maxModelCalls'
  | 'maxInputTokens'
  | 'maxOutputTokens'
  | 'maxRepairRounds'
  | 'maxCallOutputTokens'
  | 'retryOutputTokens';
export type Budgets = Readonly<
  Partial<Record<BudgetName, Readonly<Partial<Record<BudgetField, number>>>>>
>;

/**
 * `scan` counts session logs converted together, `analyses` complete analyses run together,
 * `details` the detail cards one analysis writes together.
 */
export type ConcurrencyName = 'scan' | 'analyses' | 'details';
export type Concurrency = Readonly<Partial<Record<ConcurrencyName, number>>>;

/**
 * Which sessions a scan converts: logs written in the last `days` days by one of `agents`.
 * Sessions with no more actions than `moreActionsThan` are not listed.
 */
export interface ScanRange {
  readonly days?: number;
  readonly moreActionsThan?: number;
  /** Unset reads every agent. */
  readonly agents?: readonly AgentFormat[];
  /**
   * The folders a scan reads for some agents instead of their own, as typed. Only
   * `ScanSourcesRequest` changes them.
   */
  readonly sources?: Readonly<Partial<Record<AgentFormat, readonly string[]>>>;
}

/** Sets the folders a scan reads for `agent`; without `folders`, the agent's own again. */
export interface ScanSourcesRequest {
  readonly agent: AgentFormat;
  /** Absolute, or starting with `~`. */
  readonly folders?: readonly string[];
}

/**
 * Frees the space of sessions whose logs were last written more than `days` days ago:
 * `cache` removes their converted actions, `mirrors` the copies of SSH hosts' logs, which takes
 * the sessions off the list, and `analyses` their analyses. `dryRun` only counts.
 */
export interface CleanUpRequest {
  readonly days: number;
  readonly cache: boolean;
  readonly mirrors: boolean;
  readonly analyses: boolean;
  readonly dryRun?: boolean;
}

/** What a clean-up removed, or would remove; sizes are in bytes. */
export interface CleanUpResult {
  readonly dryRun: boolean;
  /** Sessions older than the days asked for. */
  readonly sessions: number;
  readonly cacheBytes: number;
  /** Sessions copied from SSH hosts whose copies go. */
  readonly mirrors: number;
  readonly mirrorBytes: number;
  readonly analyses: number;
  readonly analysisBytes: number;
  /** Analyses still running, which are kept. */
  readonly running: number;
}

export interface ConfigView {
  readonly path: string;
  readonly exists: boolean;
  /** Unset means `last`. */
  readonly prefill?: Prefill;
  /** Default language of new analyses; unset follows the interface language, else English. */
  readonly language?: Language;
  /** Whether new analyses write detail cards by default; unset means `none`. */
  readonly details?: DetailsSetting;
  /** The choices of the last analysis started from this service, if any. */
  readonly lastUsed?: AgentChoices;
  /** The language of the last analysis started from this service, if any. */
  readonly lastLanguage?: Language;
  /** Default for every stage. */
  readonly agent: AgentSetting;
  readonly stages: Readonly<Partial<Record<AnalysisStage, AgentSetting>>>;
  readonly providers: readonly ProviderView[];
  /** The limits the file sets; the rest use `options.budgets`. */
  readonly budgets: Budgets;
  /** The numbers the file sets; the rest use `options.concurrency.defaults`. */
  readonly concurrency: Concurrency;
  /** The range the file sets; the rest use `options.scan`. */
  readonly scan: ScanRange;
  readonly issues: readonly ConfigIssue[];
  readonly options: {
    /** The default limits; a field a budget lacks does not apply to it. */
    readonly budgets: Budgets;
    /** Allowed range for per-call presentation output token limits. */
    readonly outputTokenRange: { readonly min: number; readonly max: number };
    readonly concurrency: {
      readonly defaults: Readonly<Record<ConcurrencyName, number>>;
      readonly max: Readonly<Record<ConcurrencyName, number>>;
    };
    readonly scan: {
      readonly days: number;
      readonly maxDays: number;
      readonly moreActionsThan: number;
    };
    readonly agents: readonly ConfigOption[];
    readonly protocols: readonly ConfigOption[];
    readonly efforts: readonly ConfigOption[];
    /** Ids are `AnalysisStage` values. */
    readonly stages: readonly ConfigOption[];
  };
}

export interface ProviderInput {
  readonly name: string;
  /** Name before an edit, so a renamed provider keeps its stored key. */
  readonly previousName?: string;
  readonly protocol?: string;
  readonly baseURL?: string;
  readonly apiKey: ApiKeyInput;
}

export interface ConfigInput {
  readonly prefill?: Prefill;
  readonly language?: Language;
  readonly details?: DetailsSetting;
  readonly agent: AgentSetting;
  readonly stages: Readonly<Partial<Record<AnalysisStage, AgentSetting>>>;
  readonly providers: readonly ProviderInput[];
  /** Replaces the file's limits; omitted keeps them. */
  readonly budgets?: Budgets;
  /** Replaces the file's numbers; omitted keeps them. */
  readonly concurrency?: Concurrency;
  /** Replaces the file's scan range, except its sources; omitted keeps it. */
  readonly scan?: Omit<ScanRange, 'sources'>;
}

/**
 * Lists the models a provider serves, from the form as it is, before it is saved; a saved
 * provider is sent by name with its key kept.
 */
export interface DiscoverModelsRequest {
  readonly provider: ProviderInput;
}

export interface DiscoverModelsResult {
  readonly models: readonly string[];
}

/** Lists the models an agent's own login offers; nothing is saved. */
export interface AgentModelsRequest {
  readonly client: string;
  /** Bypass the short-lived discovery cache and probe the client again. */
  readonly refresh?: boolean;
}

export interface AgentModel {
  /** What the Model field takes. */
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
  /** The model the agent uses when none is named. */
  readonly isDefault?: boolean;
  /** Reasoning effort levels this model accepts when known. */
  readonly supportedEfforts?: readonly string[];
  /** Default reasoning effort for this model when known. */
  readonly defaultEffort?: string;
  /** True when the model ID itself encodes its reasoning effort. */
  readonly effortEmbedded?: boolean;
}

export interface AgentModelsResult {
  readonly models: readonly AgentModel[];
  /** Native default model configured for this client, when known. */
  readonly defaultModel?: string;
  /** Reasoning effort levels supported by this client when a model does not specify its own. */
  readonly defaultEfforts?: readonly string[];
  /** Human-readable description of where the models were discovered from. */
  readonly source?: string;
}

/** Rough model usage of one analysis, for the confirmation dialog only. */
export function estimateTokens(conversion: ConversionSummary | undefined): {
  readonly input: number;
  readonly output: number;
} {
  if (!conversion) return { input: 0, output: 0 };
  const batches = Math.max(1, Math.ceil(conversion.actions / 11));
  // Each batch re-reads the working tree and recent actions, then names and checks it.
  const text = conversion.characters / 3;
  const input = Math.round(text * 1.6 + batches * 9000 + conversion.actions * 120);
  const output = Math.round(batches * 2200 + conversion.actions * 60);
  return { input, output };
}

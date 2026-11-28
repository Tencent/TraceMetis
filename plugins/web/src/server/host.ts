import type {
  ActionDetail,
  AgentFormat,
  AgentModelsRequest,
  AgentModelsResult,
  AgentTestRequest,
  AgentTestResult,
  AnalysisControl,
  AnalysisSnapshot,
  AnalysisSummary,
  CleanUpRequest,
  CleanUpResult,
  ConfigInput,
  ConfigView,
  ConsentState,
  DeletedAnalysis,
  DetailRequest,
  DiscoverModelsRequest,
  DiscoverModelsResult,
  HealthEntry,
  HealthTarget,
  PathCompletion,
  ScanProgress,
  ScanSourcesRequest,
  ServiceEvent,
  ServiceState,
  ServiceProbe,
  ServiceProbeRequest,
  ServiceSettingInput,
  SessionActions,
  SessionEntry,
  SshTarget,
  StartAnalysesRequest,
  Theme,
} from '../shared/protocol.js';

/** A host failure the browser can act on; other errors are reported as internal. */
export class HostError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 413 | 501 | 503 = 400,
  ) {
    super(message);
    this.name = 'HostError';
  }
}

export type HostEvent = ServiceEvent | { readonly type: 'analysis'; readonly id: string };

export interface AgentActionOptions {
  readonly background?: boolean;
}

/**
 * Everything the web service needs from the application. The server owns HTTP, access
 * control and streaming; the host owns files, conversion and analysis runs.
 */
export interface WebHost {
  state(): Promise<ServiceState>;
  setConsent(granted: boolean): Promise<ConsentState>;
  /** Saves the colors of the pages in the configuration file. */
  setTheme(theme: Theme): Promise<ServiceState>;
  sessions(): Promise<readonly SessionEntry[]>;
  /**
   * Starts a scan of the default agent locations and returns at once: on this computer, or on
   * `target`, an SSH host whose logs are copied here and converted.
   */
  scan(target?: string): Promise<ScanProgress>;
  /** Adds one log of this computer, or of the SSH host `target`. */
  importSession(path: string, format?: AgentFormat, target?: string): Promise<SessionEntry>;
  /** The folders and session logs a partly typed path can continue with, here or on `target`. */
  completePath(path: string, target?: string): Promise<PathCompletion>;
  /** The hosts of the user's SSH configuration. */
  sshTargets(): Promise<readonly SshTarget[]>;
  /** Frees the space of old sessions; running analyses are kept. */
  cleanUp(request: CleanUpRequest): Promise<CleanUpResult>;
  /** A followed session's latest complete analysis continues by itself when its log grows. */
  followSession(id: string, follow: boolean): Promise<SessionEntry>;
  /** The converted actions of a session; a log that has grown is converted again first. */
  sessionActions(id: string): Promise<SessionActions>;
  /** `index` is 1-based, counted over `sessionActions`. */
  sessionActionDetail(id: string, index: number): Promise<ActionDetail>;
  analyses(): Promise<readonly AnalysisSummary[]>;
  startAnalyses(request: StartAnalysesRequest): Promise<readonly AnalysisSummary[]>;
  /** Shows an analysis that another process runs in `directory`. */
  attach(directory: string): Promise<AnalysisSummary>;
  control(id: string, action: AnalysisControl): Promise<AnalysisSummary>;
  /** Writes detail cards for the finished tree of an analysis that is not running. */
  requestDetails(id: string, request: DetailRequest): Promise<AnalysisSummary>;
  /**
   * Takes an analysis that nothing runs off the list. Its files go too when they are in the
   * work directory; an analysis written elsewhere keeps them.
   */
  deleteAnalysis(id: string): Promise<DeletedAnalysis>;
  /** Committed state; never triggers analysis. */
  analysis(id: string): Promise<AnalysisSnapshot>;
  /** `index` is 1-based. */
  actionDetail(id: string, index: number): Promise<ActionDetail>;
  /** Converted actions of a delegated subagent's own trajectory log. */
  subagentActions?(id: string, subagentId: string): Promise<SessionActions>;
  /** `index` is 1-based, counted over `subagentActions`. */
  subagentActionDetail?(id: string, subagentId: string, index: number): Promise<ActionDetail>;
  /** Starts or resumes a goal-tree analysis of a delegated subagent's trajectory log. */
  analyzeSubagent?(id: string, subagentId: string): Promise<AnalysisSummary>;
  exportPage(id: string): Promise<{ readonly filename: string; readonly html: string }>;
  log(id: string): Promise<readonly string[]>;
  config(): Promise<ConfigView>;
  saveConfig(input: ConfigInput): Promise<ConfigView>;
  /** Saves the folders a scan reads for one agent, or goes back to the agent's own. */
  setScanSources?(request: ScanSourcesRequest): Promise<ServiceState>;
  /** Saves the analysis service new analyses may run on; other settings stay. */
  saveServiceSettings?(input: ServiceSettingInput): Promise<ConfigView>;
  /** Asks the analysis service for its state and profiles; fails when it does not answer. */
  probeService?(request: ServiceProbeRequest): Promise<ServiceProbe>;
  /** Asks a provider which models it serves; fails when it does not list them. */
  discoverModels(request: DiscoverModelsRequest): Promise<DiscoverModelsResult>;
  /** Asks an agent which models its own login offers; no turn runs. */
  agentModels(request: AgentModelsRequest): Promise<AgentModelsResult>;
  /** Sends each agent and model of the stages a short message, or lists them in a dry run. */
  testAgents(request: AgentTestRequest): Promise<AgentTestResult>;
  /** Checks one agent login or provider, or all of them, and returns every entry. */
  checkHealth(target?: HealthTarget): Promise<readonly HealthEntry[]>;
  /**
   * Runs the install command of a missing agent, then checks it again. With `background`, it
   * resolves once the command runs: progress, the check and a failure arrive as `health` events.
   */
  installAgent?(id: string, options?: AgentActionOptions): Promise<readonly HealthEntry[]>;
  /** Runs the browser sign-in of an agent until it ends, then checks it again; as `installAgent`. */
  logInAgent?(id: string, options?: AgentActionOptions): Promise<readonly HealthEntry[]>;
  /** Stops a browser sign-in that is still waiting. */
  cancelAgentAction?(id: string): Promise<readonly HealthEntry[]>;
  /** `analysis` events say that committed state may have changed; the server rereads it. */
  subscribe(listener: (event: HostEvent) => void): () => void;
}

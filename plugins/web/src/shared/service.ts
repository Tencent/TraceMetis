import type { FrameLabel, GoalSnapshot, Presentation } from '@tracemetis/core';
import type {
  AgentFormat,
  AgentSetting,
  AnalysisStage,
  AnalysisState,
  AnalysisSummary,
  ConfigOption,
  DetailsSetting,
  Language,
} from './protocol.js';

/** Wire types of the analysis service that `tracemetis serve` runs, and of its control panel. */

/** Where the API lives on the service's address. */
export const SERVICE_API_PATH = '/api/v1/tracemetis';
export const SERVICE_API_VERSION = 1;
export const SERVICE_DEFAULT_PORT = 8766;

/**
 * A named way to analyze a log: the agent, provider, model and effort of its stages, and what it
 * writes. Empty fields fall back to the saved settings of the computer the service runs on.
 */
export interface AnalysisProfile {
  readonly name: string;
  readonly description?: string;
  /** Default for every stage. */
  readonly agent: AgentSetting;
  readonly stages?: Readonly<Partial<Record<AnalysisStage, AgentSetting>>>;
  /** Language of the reader text; a request may choose another. */
  readonly language?: Language;
  /** Whether every block's detail card is written; a request may choose otherwise. */
  readonly details?: DetailsSetting;
}

export interface ProfileList {
  /** The profile of an analysis that names none. */
  readonly default: string;
  readonly profiles: readonly AnalysisProfile[];
}

/** `paused` takes no new work and starts none of the analyses waiting; running ones go on. */
export type ServiceRunState = 'running' | 'paused';

/** What `GET /api/v1/tracemetis` answers, so a client can tell the service is there. */
export interface ServiceInfo {
  readonly service: 'tracemetis';
  readonly api: number;
  readonly version: string;
  readonly state: ServiceRunState;
  readonly defaultProfile: string;
  readonly profiles: number;
  /** Log formats an upload may be in. */
  readonly formats: readonly AgentFormat[];
}

/** The control panel's view of the service. */
export interface ServiceStatus extends ServiceInfo {
  readonly startedAt: string;
  readonly pausedAt?: string;
  /** The API's address. */
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly workDirectory: string;
  readonly configPath: string;
  /** Analyses on the list by state. */
  readonly analyses: Readonly<Partial<Record<AnalysisState, number>>>;
  /** Complete analyses that run at once; the rest wait. */
  readonly concurrency: number;
  /** Largest upload accepted, in bytes. */
  readonly maxUploadBytes: number;
}

/** An analysis the service runs, with the profile it started with. */
export interface ServiceAnalysis extends AnalysisSummary {
  readonly profile?: string;
  /** Size of the uploaded log, in bytes. */
  readonly sourceBytes?: number;
}

/** Query parameters of `POST /analyses`, whose body is the session log. */
export interface SubmitRequest {
  /** Detected from the log when omitted. */
  readonly format?: AgentFormat;
  /** The default profile when omitted. */
  readonly profile?: string;
  readonly title?: string;
  readonly language?: Language;
  /** Write every block's detail card; the profile's choice when omitted. */
  readonly details?: boolean;
}

export type ServiceLogLevel = 'info' | 'warn' | 'error';

export interface ServiceLogLine {
  /** Increases by one per line, so a reader asks for those after the last it has. */
  readonly seq: number;
  readonly at: string;
  readonly level: ServiceLogLevel;
  readonly text: string;
}

export interface ServiceLogs {
  readonly lines: readonly ServiceLogLine[];
  /** Ask with `after` set to this for the lines that follow. */
  readonly next: number;
}

/** Lines of one analysis's own log after `after`; `next` continues it. */
export interface AnalysisLog {
  readonly lines: readonly string[];
  readonly next: number;
}

/** A file of an analysis directory, by its path inside it with `/` separators. */
export interface ServiceFile {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface ServiceFileList {
  readonly files: readonly ServiceFile[];
}

/** What the profile editor offers. */
export interface ProfileOptions {
  readonly agents: readonly ConfigOption[];
  readonly efforts: readonly ConfigOption[];
  readonly stages: readonly ConfigOption[];
  readonly languages: readonly ConfigOption[];
  /** Providers saved on the service's computer. */
  readonly providers: readonly string[];
}

/** The latest committed tree of an analysis, with box titles and the detail cards written. */
export interface ServiceResult {
  readonly summary: ServiceAnalysis;
  readonly snapshot?: GoalSnapshot;
  readonly labels?: Readonly<Record<string, FrameLabel>>;
  readonly presentation?: Presentation;
}

export type ServiceControl = 'cancel' | 'resume';

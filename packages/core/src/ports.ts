import type {
  ArtifactRef,
  Checkpoint,
  CommittedView,
  JsonValue,
  SessionView,
  SourceRef,
  TraceBatch,
  ViewRequest,
} from '@tracemetis/contracts';
import type { OperationContext, RunContext } from './context.js';

export interface DiscoveryRequest {
  /**
   * URIs of directories the user agreed to have scanned. Without it, the source looks
   * only in the default locations of its format.
   */
  readonly roots?: readonly string[];
}

/** One readable trace, described cheaply enough to list many of them. */
export interface DiscoveredTrace {
  /** Passed unchanged to `read`. The source resolves related files, such as child-agent logs. */
  readonly source: SourceRef;
  /**
   * Short label for the list: the name the agent gave the session, else something such as the
   * project directory or the first user message.
   */
  readonly title?: string;
  /** The first user message, when the title is something else. */
  readonly request?: string;
  readonly startedAt?: string;
  readonly updatedAt?: string;
  /** Total size of the files behind the trace. */
  readonly sizeBytes?: number;
  /** Working directory the agent recorded, for grouping traces by project. */
  readonly directory?: string;
  /** Native ID of the session that started this one, for subagent traces. */
  readonly parentSession?: string;
}

export interface TraceSource {
  /**
   * Lists the traces this source can read, each once. The host calls it only with the
   * user's consent. It reads no more than the listing needs; parsing belongs to `read`.
   * Sources that cannot enumerate their inputs, such as a pipe, omit it.
   */
  discover?(request: DiscoveryRequest, context: OperationContext): AsyncIterable<DiscoveredTrace>;
  /**
   * One finite read of the complete events available at invocation, starting at the committed
   * cursor. Capture an input boundary so an active trace cannot keep this call open forever.
   * Leave partial trailing records for the next call; do not advance a cursor past them.
   * End after the batch with `complete: true`. Watching and repeated reads belong to the host.
   */
  read(source: SourceRef, context: RunContext, cursor?: string): AsyncIterable<TraceBatch>;
}

/** Reasoning effort. A hint: backends without an effort setting ignore it. */
export type Effort =
  'off' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

export interface ModelRequest {
  /** Omit to let the Agent use its user-configured model. */
  readonly model?: string | undefined;
  readonly messages: readonly {
    readonly role: 'system' | 'user' | 'assistant';
    readonly content: string;
  }[];
  readonly maxOutputTokens: number;
  readonly responseSchema?: JsonValue;
  /** Omit to keep the Agent's configured effort. */
  readonly effort?: Effort;
}

export interface ModelResponse {
  readonly content: string;
  /** Absent when neither the backend nor the caller identifies a model. */
  readonly model?: string | undefined;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  /** Durable SDK conversation and invocation identities, when the provider exposes them. */
  readonly conversationId?: string;
  readonly invocationId?: string;
}

export interface ModelConversation {
  generate(request: ModelRequest, context: RunContext): Promise<ModelResponse>;
  close(): Promise<void>;
}

export interface ModelProvider {
  generate(request: ModelRequest, context: RunContext): Promise<ModelResponse>;
  /** An isolated conversation; successive generations retain its native history. */
  openConversation?(context: RunContext): Promise<ModelConversation>;
}

/** Existing exporter name for the shared, framework-independent session view. */
export type SessionExport = SessionView;

/** Everything a shareable view needs, grouped by session. */
export interface ExportInput {
  readonly sessions: readonly SessionExport[];
}

export interface Exporter {
  export(input: ExportInput, context: RunContext): Promise<readonly ArtifactRef[]>;
}

/** Read-only host service, composed over the store; not a new plugin capability. */
export interface CommittedViewReader {
  /**
   * Resolve every artifact from the same committed checkpoint. Return null when no checkpoint
   * exists or none is newer than `afterRevision`. Missing or inconsistent committed artifacts
   * are errors, not a partial view or null. Reading never triggers analysis or model calls.
   */
  readLatest(request: ViewRequest, context: OperationContext): Promise<CommittedView | null>;
}

export interface ArtifactStore {
  /** Read-only operations also serve viewers, outside an analysis invocation or model budget. */
  read(ref: ArtifactRef, context: OperationContext): Promise<Uint8Array>;
  write(content: Uint8Array, mediaType: string, context: RunContext): Promise<ArtifactRef>;
  loadCheckpoint(runId: string, context: OperationContext): Promise<Checkpoint | null>;
  /**
   * Atomically commit bindings and cursors. Reject stale writers; expectedRevision=null means
   * create only. The new revision must equal (expectedRevision ?? 0) + 1. A failed commit must
   * leave the previous checkpoint visible. View readers expose only committed artifacts.
   */
  commitCheckpoint(
    checkpoint: Checkpoint,
    expectedRevision: number | null,
    context: RunContext,
  ): Promise<void>;
}

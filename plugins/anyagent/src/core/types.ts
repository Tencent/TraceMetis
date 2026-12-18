export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };
export type BackendId =
  'claude' | 'cursor' | 'codex' | 'pi' | 'codebuddy' | 'antigravity' | (string & {});

export type LlmProtocol = 'chat-completions' | 'responses' | 'anthropic-messages';
export interface LlmServiceConfig {
  /** LiteLLM exposes all three protocols; other services must expose their selected protocol. */
  type?: 'openai-compatible' | 'anthropic-compatible' | 'litellm';
  baseURL: string;
  model: string;
  /** Runtime-only secret. Use an environment reference for config files and resumed sessions. */
  apiKey: string | { env: string };
}
export interface ResolvedLlmService {
  id: string;
  type: NonNullable<LlmServiceConfig['type']>;
  protocol: LlmProtocol;
  baseURL: string;
  model: string;
  apiKey: string;
}

/**
 * An unattended agent that answers from the text it is given: sessions have no tools, MCP
 * servers, project instructions or user interaction.
 */
export interface AgentDefinition {
  name: string;
  instructions: string;
}
export interface BackendOptions {
  model?: string | undefined;
  /** Named LLM service registered on the runtime. Omit to use the backend's existing authentication. */
  llm?: string | undefined;
  /** Provider-specific options; adapters must validate supported keys. */
  options?: JsonObject;
}
export interface SessionOptions extends BackendOptions {
  backend: BackendId;
  workspace?: string;
  requiredCapabilities?: Array<Exclude<keyof Capabilities, 'outputLimit'>>;
}
export interface Capabilities {
  outputLimit?: 'request-and-result' | 'result';
  resume: boolean;
  cancellation: boolean;
  textStreaming: boolean;
  customModelEndpoint?: boolean;
}
export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled';
export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}
export type AdapterEvent =
  | { type: 'message.delta'; text: string }
  | { type: 'message.completed'; text: string }
  | { type: 'usage.updated'; usage: Usage };
export type EventData =
  | AdapterEvent
  | { type: 'run.started'; prompt: string; backend: string }
  | { type: 'run.completed'; output: string }
  | { type: 'run.failed'; error: string }
  | { type: 'run.cancelled'; output: string };
export type AgentEvent = EventData & {
  version: 1;
  id: string;
  sequence: number;
  timestamp: string;
  sessionId: string;
  runId: string;
};
export interface RunResult {
  sessionId: string;
  runId: string;
  status: 'completed' | 'failed' | 'cancelled';
  output: string;
  error?: string;
  usage?: Usage | undefined;
  requestedModel?: string | undefined;
  reportedModel?: string | undefined;
}
export interface RunOptions {
  /** Includes a result-time check with mandatory reported usage. */
  maxOutputTokens?: number | undefined;
}
export interface AdapterContext extends RunOptions {
  signal: AbortSignal;
  workspace: string;
  sessionId: string;
  runId: string;
  agent: AgentDefinition;
  model?: string | undefined;
  /** Resolved per-run connection; never serialize this object into state or events. */
  llm?: ResolvedLlmService | undefined;
  options: JsonObject;
  state: JsonObject;
  prompt: string;
  emit(event: AdapterEvent): void;
  /** Persistable session state, including continuation keys but no vendor credentials or per-run bearer tokens. */
  setState(state: JsonObject): void;
}
/** A model the backend's own login offers; `id` is what `model` accepts. */
export interface ModelChoice {
  id: string;
  name?: string;
  description?: string;
  /** The model the backend uses when none is named. */
  isDefault?: boolean;
  /** Reasoning effort levels this model supports when known. */
  supportedEfforts?: readonly string[];
  /** The model's default reasoning effort when known. */
  defaultEffort?: string;
  /** True when the model ID itself encodes its reasoning effort. */
  effortEmbedded?: boolean;
}
export interface AgentAdapter {
  readonly id: string;
  readonly capabilities: Capabilities;
  readonly llmProtocols?: readonly LlmProtocol[];
  validate?(agent: AgentDefinition, options: SessionOptions): void;
  /** Lists the models of the backend's own login without starting a turn. */
  listModels?(signal: AbortSignal): Promise<ModelChoice[]>;
  run(
    context: AdapterContext,
  ): Promise<{ output: string; usage?: Usage | undefined; reportedModel?: string | undefined }>;
}
export interface SessionSnapshot {
  version: 1;
  id: string;
  agentName: string;
  definitionHash: string;
  /** Non-secret endpoint binding: key rotation is allowed, changing endpoints requires a new session. */
  llmServiceHash?: string;
  options: SessionOptions & { workspace: string };
  createdAt: string;
  updatedAt: string;
  state: JsonObject;
  messages: Array<{ role: 'user' | 'assistant'; text: string; runId: string }>;
  lastRun?: { id: string; status: RunStatus | 'interrupted' };
}
export interface SessionStore {
  save(snapshot: SessionSnapshot): Promise<void>;
  load(id: string): Promise<SessionSnapshot | undefined>;
  list(): Promise<SessionSnapshot[]>;
  append(event: AgentEvent): Promise<void>;
  events(id: string): Promise<AgentEvent[]>;
}

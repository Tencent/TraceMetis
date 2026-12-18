import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AntigravityAdapter,
  AnyAgent,
  ClaudeAdapter,
  CodeBuddyAdapter,
  CodexAdapter,
  CursorAdapter,
  PiAdapter,
  FileSessionStore,
  mergeModelChoices,
  parseCodexLocalConfig,
  readCodexLocalCatalog,
  type AgentAdapter,
  type AgentSession,
  type CodexLocalCatalog,
  type CodexLocalProvider,
  type LlmServiceConfig,
  type ModelChoice,
} from '@tracemetis/anyagent';
import type {
  Effort,
  ModelConversation,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  RunContext,
} from '@tracemetis/core';
import { claudeAdapter } from './claude.js';
import { codebuddyAdapter } from './codebuddy.js';

export type AgentClient = 'claude' | 'codex' | 'pi' | 'cursor' | 'codebuddy' | 'antigravity';
export {
  mergeModelChoices,
  parseCodexLocalConfig,
  readCodexLocalCatalog,
  type CodexLocalCatalog,
  type CodexLocalProvider,
  type ModelChoice,
};
export type Services = Record<string, LlmServiceConfig>;

/** Reasoning effort levels accepted by each client backend. */
export const CLIENT_EFFORTS: Readonly<Record<AgentClient, readonly Effort[]>> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  pi: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  cursor: [],
  codebuddy: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  antigravity: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
};

/** Maps a requested effort to one accepted by `client`, or undefined when unsupported. */
export function effortForClient(
  client: AgentClient,
  effort: Effort | undefined,
): Effort | undefined {
  if (!effort) return undefined;
  const allowed = CLIENT_EFFORTS[client];
  if (!allowed.length) return undefined;
  if (allowed.includes(effort)) return effort;
  if (client === 'pi' && effort === 'none') return 'off';
  if (client === 'codex' && effort === 'off') return 'none';
  if (client === 'antigravity' && effort === 'off') return 'none';
  return undefined;
}

/** The SDK validates URLs, service names and compatible protocols before opening a session. */
export function parseServices(json: string): Services {
  const services = JSON.parse(json) as Services;
  if (!services || typeof services !== 'object' || Array.isArray(services))
    throw new Error('Expected a JSON object of named LLM services');
  for (const service of Object.values(services)) {
    if (!service || typeof service.apiKey !== 'object' || !service.apiKey?.env)
      throw new Error('Use an environment variable reference in apiKey.env');
  }
  validateServices(services);
  return services;
}

/** Apply the SDK's complete endpoint schema to a selected service. */
export function validateServices(services: Services): void {
  new AnyAgent({ adapters: [], services });
}

/** Check every role before starting a pipeline; no session or SDK process is created. */
export function validateServiceBindings(
  services: Services,
  bindings: readonly { client: AgentClient; service?: string }[],
): void {
  const runtime = new AnyAgent({
    services,
    adapters: [
      new ClaudeAdapter(),
      new CodexAdapter(),
      new PiAdapter(),
      new CursorAdapter(),
      new CodeBuddyAdapter(),
      new AntigravityAdapter(),
    ],
  });
  const available = runtime.modelServices();
  for (const { client, service } of bindings) {
    if (service && !available.find((s) => s.id === service)?.backends.includes(client))
      throw new Error(`Model service ${service} is not compatible with ${client}`);
  }
}

/**
 * The models an agent's own login offers, asked of the agent as an analysis on that login sets
 * it up. No turn starts, so no tokens are spent. Cursor needs `cursorModels`, the host's call
 * that lists its account's models.
 */
export async function listAgentModels(
  client: AgentClient,
  signal: AbortSignal,
  options: { cursorModels?: () => Promise<unknown> } = {},
): Promise<ModelChoice[]> {
  const adapters: Record<AgentClient, () => AgentAdapter> = {
    claude: () => claudeAdapter(true),
    codex: () => new CodexAdapter(),
    pi: () => new PiAdapter(),
    cursor: () => new CursorAdapter(options.cursorModels ? { models: options.cursorModels } : {}),
    codebuddy: () => codebuddyAdapter(),
    antigravity: () => new AntigravityAdapter(),
  };
  const chosen = adapters[client]();
  if (!chosen.listModels) throw new Error(`${client} cannot list its models`);
  return chosen.listModels(signal);
}

export interface AgentCall {
  client: AgentClient;
  sessionId: string;
  runId: string;
  nativeSessionId?: string;
  requestedModel?: string | undefined;
  reportedModel?: string;
  identitySource: 'sdk-reported' | 'thread-model' | 'requested' | 'backend-default';
  elapsedMs: number;
  status: 'completed' | 'failed' | 'cancelled';
  continued: boolean;
  inputTokens?: number;
  outputTokens?: number;
  /** Safe classification only; raw transport errors and failed output stay private. */
  failure?: {
    code:
      | 'authentication-required'
      | 'authentication-rejected'
      | 'unavailable'
      | 'api-error'
      | 'usage'
      | 'output-limit'
      | 'backend';
    message: string;
  };
}

/** The endpoint could not be reached or said it cannot serve now. */
const UNAVAILABLE =
  /\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)\b|fetch failed|socket hang up|connection (?:error|refused|reset)|network error|service unavailable|bad gateway|gateway time-?out|overloaded|\b(?:502|503|504|529)\b/i;
const REJECTED = /\b(?:401|403)\b|unauthori[sz]ed|invalid[_ ]api[_ ]key|incorrect api key/i;
const OUTPUT_LIMIT = /\bstopped with length\b|\bcut at (?:its )?length\b|\bspent on reasoning\b/i;
const unavailable = {
  code: 'unavailable',
  message: 'The model endpoint could not be reached or is not serving requests now.',
} as const;

function failureReason(
  client: AgentClient,
  error: string | undefined,
  output: string,
  maxOutputTokens: number,
  invalidUsage: boolean,
): NonNullable<AgentCall['failure']> {
  if (client === 'antigravity' && error && /authentication required|not signed in/i.test(error))
    return {
      code: 'authentication-required',
      message: 'Antigravity is not signed in. Run agy once and sign in with your Google account.',
    };
  if (client === 'pi' && error && /no usable pi model|no api key found/i.test(error))
    return {
      code: 'authentication-required',
      message: 'Pi is not logged in. Run pi and /login, or configure a provider.',
    };
  if (
    client === 'codebuddy' &&
    error &&
    /not logged in|not signed in|authentication required|please login/i.test(error)
  )
    return {
      code: 'authentication-required',
      message: 'CodeBuddy is not logged in. Run codebuddy and /login, or configure a provider.',
    };
  // Claude's SDK marks authentication messages as assistant output, then reports only
  // "Claude returned an API error.". Match known markers without echoing that output.
  if (client === 'claude' && error === 'Claude returned an API error.') {
    if (/^\s*Not logged in\b/i.test(output))
      return {
        code: 'authentication-required',
        message:
          'Claude is not logged in. Check the current user Claude login/settings, or the service explicitly selected in ~/.tracemetis/config.json.',
      };
    if (
      /^\s*(?:Invalid API key|Invalid authentication credentials|Authentication failed)\b/i.test(
        output,
      )
    )
      return {
        code: 'authentication-rejected',
        message:
          'Claude rejected authentication. Check the selected service API key or current user Claude login.',
      };
    if (/^\s*API Error\b/i.test(output) && UNAVAILABLE.test(output)) return { ...unavailable };
    return {
      code: 'api-error',
      message:
        'Claude returned an API error. Check the selected service credentials, base URL and model.',
    };
  }
  if (invalidUsage || error === 'Missing or out-of-budget output token usage.')
    return {
      code: 'usage',
      message: `The SDK omitted valid token usage or exceeded the requested output limit (${maxOutputTokens} tokens).`,
    };
  if (error && OUTPUT_LIMIT.test(error))
    return {
      code: 'output-limit',
      message: `The model reached the output token limit before finishing its answer (requested at most ${maxOutputTokens} tokens).`,
    };
  if (error && UNAVAILABLE.test(error)) return { ...unavailable };
  if (error && REJECTED.test(error))
    return {
      code: 'authentication-rejected',
      message: 'The model endpoint rejected authentication. Check the API key or agent login.',
    };
  return {
    code: 'backend',
    message: 'The SDK backend failed; inspect the private session journal for its diagnostic.',
  };
}

/** Where a backend keeps its native session ID in the AnyAgent session state, when not `sessionId`. */
const NATIVE_ID: Partial<Record<AgentClient, string>> = {
  codex: 'threadId',
  antigravity: 'conversationId',
};

export interface ProviderOptions {
  /** Root for AnyAgent records and workspaces; native configuration remains with the user. */
  stateDirectory?: string;
  /** Continue a saved labeler with the same backend, model, service and instructions. */
  resumeSessionId?: string;
  client: AgentClient;
  role: 'labeler' | 'namer' | 'reorganizer';
  services?: Services;
  service?: string;
  /**
   * Repeat the instructions at the top of a session's first prompt. User Claude settings can
   * replace the SDK system prompt, so this defaults to on for Claude without a selected service.
   */
  inlineInstructions?: boolean;
  /** Replaces the effort of every request. */
  effort?: Effort;
  /** Used when the requested effort is unsupported by the resolved model. */
  fallbackEffort?: Effort;
  /** A factory receives the effort of the call in progress. */
  adapter?: AgentAdapter | ((effort: () => Effort | undefined) => AgentAdapter);
  onStart?: (request: ModelRequest, prompt: string) => Promise<void>;
  onResult?: (call: AgentCall, output: string, request: ModelRequest) => Promise<void>;
}

interface Session {
  agent: AgentSession;
}

/** Owns one conversation per batch; a fix round continues it. `openConversation` starts an isolated one. */
export class AnyAgentModelProvider implements ModelProvider {
  private labeler?: Session;
  private busy = false;
  private readonly conversations = new Set<ModelConversation>();
  /** Effort of the call in progress; Claude, Codex, Pi and CodeBuddy backends apply it. */
  private effort: Effort | undefined;

  private resumeId: string | undefined;

  constructor(private readonly options: ProviderOptions) {
    if (options.resumeSessionId && options.role !== 'labeler')
      throw new Error('Only labeler sessions can be resumed');
    this.resumeId = options.resumeSessionId;
  }

  private directory(): string {
    return resolve(
      this.options.stateDirectory ?? join(homedir(), '.tracemetis'),
      'agents',
      this.options.client,
    );
  }

  private async open(model: string | undefined, instructions: string): Promise<Session> {
    const { client, role, service, services, adapter } = this.options;
    const root = this.directory();
    const workspaces = join(root, 'workspaces');
    await mkdir(workspaces, { recursive: true, mode: 0o700 });
    const effort = () => effortForClient(client, this.effort);
    const fallbackEffort = () => effortForClient(client, this.options.fallbackEffort);
    // Custom external providers do not carry model reasoning metadata; only enable Pi thinking when explicitly configured.
    const piEffort = () => effortForClient('pi', service ? this.options.effort : this.effort);
    const antigravityEffort =
      client === 'antigravity' && (!model || !/-(none|low|medium|high|xhigh|max)$/i.test(model))
        ? effortForClient('antigravity', this.options.effort)
        : undefined;
    const adapters = {
      claude: () => claudeAdapter(!service, undefined, effort),
      codex: () => new CodexAdapter({ effort, fallbackEffort }),
      pi: () => new PiAdapter({ thinkingLevel: piEffort }),
      cursor: () => new CursorAdapter(),
      codebuddy: () => codebuddyAdapter(undefined, effort),
      // Antigravity model names carry their effort; only an effort set for the stage is passed.
      antigravity: () =>
        new AntigravityAdapter(antigravityEffort ? { effort: antigravityEffort } : {}),
    };
    const runtime = new AnyAgent({
      adapters: [typeof adapter === 'function' ? adapter(effort) : (adapter ?? adapters[client]())],
      store: new FileSessionStore(join(root, 'sessions')),
      ...(services ? { services } : {}),
    });
    const definition = { name: role, instructions };
    if (this.resumeId) {
      const agent = await runtime.resumeSession(this.resumeId, definition);
      if (
        agent.snapshot.options.backend !== client ||
        agent.snapshot.options.model !== model ||
        agent.snapshot.options.llm !== service
      ) {
        await agent.close();
        throw new Error('Resume requires the same backend, model and service');
      }
      this.resumeId = undefined;
      return { agent };
    }
    const workspace = await mkdtemp(join(workspaces, role + '-'));
    try {
      const agent = await runtime.createSession(definition, {
        backend: client,
        ...(model === undefined ? {} : { model }),
        workspace,
        requiredCapabilities: ['resume', 'cancellation'],
        ...(service ? { llm: service } : {}),
      });
      return { agent };
    } catch (error) {
      await rm(workspace, { recursive: true, force: true });
      throw error;
    }
  }

  private async release(session: Session) {
    await session.agent.close();
  }

  async close(): Promise<void> {
    await Promise.all([...this.conversations].map((c) => c.close()));
    if (this.labeler) {
      const current = this.labeler;
      delete this.labeler;
      await this.release(current);
    }
  }

  async openConversation(context: RunContext): Promise<ModelConversation> {
    context.signal.throwIfAborted();
    // A child owns its native session. Different nodes never share a labeler history.
    const options = { ...this.options };
    delete options.resumeSessionId;
    const child = new AnyAgentModelProvider(options);
    const lifetime = new AbortController();
    const conversation: ModelConversation = {
      generate(request, run) {
        const signal = AbortSignal.any([context.signal, run.signal, lifetime.signal]);
        signal.throwIfAborted();
        return child.generate(request, { ...run, signal });
      },
      close: async () => {
        lifetime.abort();
        await child.close();
        this.conversations.delete(conversation);
      },
    };
    this.conversations.add(conversation);
    return conversation;
  }

  async generate(request: ModelRequest, context: RunContext): Promise<ModelResponse> {
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(1_200_000)]);
    signal.throwIfAborted();
    if (this.busy) throw new Error('Overlapping calls on one batch provider');
    const { client } = this.options;
    const model =
      request.model ??
      (this.options.service ? this.options.services?.[this.options.service]?.model : undefined);
    const system = request.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const messages = request.messages.filter((m) => m.role !== 'system');
    if (
      (request.model !== undefined && !request.model.trim()) ||
      messages.at(-1)?.role !== 'user' ||
      !Number.isSafeInteger(request.maxOutputTokens) ||
      request.maxOutputTokens < 1
    )
      throw new Error('Invalid Agent SDK request');
    if (
      this.labeler &&
      (this.labeler.agent.agent.instructions !== system ||
        this.labeler.agent.snapshot.options.model !== model)
    )
      throw new Error('Labeler model or instructions changed within a batch');
    const continued = !!this.labeler || !!this.resumeId;
    // JSON repairs already include the last assistant reply and its correction instruction.
    const lastAssistant = messages.at(-2);
    const previous = this.labeler?.agent.snapshot.messages.at(-1);
    const inline =
      this.options.inlineInstructions ?? (client === 'claude' && !this.options.service);
    const prompt =
      continued &&
      lastAssistant?.role === 'assistant' &&
      previous?.role === 'assistant' &&
      previous.text === lastAssistant.content
        ? messages.at(-1)!.content
        : (inline && system && !continued ? `<system>\n${system}\n</system>\n\n` : '') +
          messages
            .map((m) => (messages.length === 1 ? m.content : m.role + ':\n' + m.content))
            .join('\n\n');
    this.busy = true;
    let current: Session | undefined;
    let keep = false;
    try {
      await this.options.onStart?.(request, prompt);
      current = this.labeler ?? (await this.open(model, system));
      signal.throwIfAborted();
      this.effort = this.options.effort ?? request.effort;
      const started = Date.now();
      const run = current.agent.start(prompt, { maxOutputTokens: request.maxOutputTokens });
      const cancel = () => {
        run.cancel();
      };
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      const result = await run.result().finally(() => signal.removeEventListener('abort', cancel));
      const { inputTokens, outputTokens } = result.usage ?? {};
      const validUsage = [inputTokens, outputTokens].every(
        (v) => Number.isSafeInteger(v) && v! >= 0,
      );
      const nativeId = current.agent.snapshot.state[NATIVE_ID[client] ?? 'sessionId'];
      const call: AgentCall = {
        client,
        sessionId: result.sessionId,
        runId: result.runId,
        elapsedMs: Date.now() - started,
        continued,
        status: result.status === 'completed' && !validUsage ? 'failed' : result.status,
        requestedModel: model,
        ...(result.reportedModel ? { reportedModel: result.reportedModel } : {}),
        identitySource: result.reportedModel
          ? client === 'codex'
            ? 'thread-model'
            : 'sdk-reported'
          : model === undefined
            ? 'backend-default'
            : 'requested',
        ...(typeof nativeId === 'string' ? { nativeSessionId: nativeId } : {}),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(result.status === 'failed' || (result.status === 'completed' && !validUsage)
          ? {
              failure: failureReason(
                client,
                result.error,
                result.output,
                request.maxOutputTokens,
                result.status === 'completed' && !validUsage,
              ),
            }
          : {}),
      };
      // Backend diagnostics can include transport secrets. Only normalized metadata is journaled.
      await this.options.onResult?.(
        call,
        call.status === 'completed' ? result.output : '',
        request,
      );
      signal.throwIfAborted();
      if (call.status !== 'completed')
        throw new Error(
          client +
            ' SDK run ' +
            call.status +
            ' (' +
            run.id +
            ')' +
            (call.failure ? ': ' + call.failure.message : '') +
            ' Private journal: ' +
            join(this.directory(), 'sessions', result.sessionId + '.jsonl'),
        );
      keep = true;
      this.labeler = current;
      return {
        model: result.reportedModel ?? model,
        content: result.output,
        inputTokens: inputTokens!,
        outputTokens: outputTokens!,
        conversationId: result.sessionId,
        invocationId: result.runId,
      };
    } finally {
      try {
        if (current && !keep) {
          delete this.labeler;
          await this.release(current);
        }
      } finally {
        this.busy = false;
      }
    }
  }
}

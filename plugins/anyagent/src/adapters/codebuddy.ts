import type { ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import type * as CodeBuddySdk from '@tencent-ai/agent-sdk';
import type { SessionOptions as Options } from '@tencent-ai/agent-sdk';
import type {
  AdapterContext,
  AgentAdapter,
  AgentDefinition,
  ModelChoice,
  SessionOptions,
  Usage,
} from '../core/types.js';
import { AnyAgentError, abortable, object, string } from '../core/errors.js';
import { checkOptions, modelChoices, silentPrompt } from './shared.js';

const CHILD_EXIT_GRACE_MS = 2_000;

function waitForChildClose(
  child: ChildProcess | null | undefined,
  graceMs = CHILD_EXIT_GRACE_MS,
): Promise<void> | undefined {
  if (!child || child.exitCode !== null || child.signalCode !== null) return undefined;
  return new Promise<void>((resolve) => {
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      clearTimeout(timer);
      clearTimeout(forceTimer);
      resolve();
    };
    child.once('close', done);
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        done();
        return;
      }
      forceTimer = setTimeout(done, 200);
      forceTimer.unref?.();
    }, graceMs);
    timer.unref?.();
  });
}

type CodeBuddyModule = Pick<
  typeof CodeBuddySdk,
  'unstable_v2_createSession' | 'unstable_v2_resumeSession'
> &
  Partial<Pick<typeof CodeBuddySdk, 'query'>>;
export class CodeBuddyAdapter implements AgentAdapter {
  readonly id = 'codebuddy';
  readonly llmProtocols = ['chat-completions'] as const;
  readonly capabilities = {
    outputLimit: 'request-and-result' as const,
    resume: true,
    cancellation: true,
    textStreaming: true,
    customModelEndpoint: true,
  };
  constructor(
    // Keep optional vendor declarations out of the public SDK type graph.
    private options: {
      load?: () => Promise<unknown>;
      pathToCodebuddyCode?: string;
      env?: Record<string, string | undefined>;
      exitGraceMs?: number;
    } = {},
  ) {}
  validate(_agent: AgentDefinition, options: SessionOptions): void {
    checkOptions(options.options ?? {}, ['effort']);
    if (
      options.options?.effort !== undefined &&
      !['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(String(options.options.effort))
    )
      throw new AnyAgentError('INVALID_OPTION', 'Unsupported CodeBuddy effort.');
  }
  private async sdk(): Promise<CodeBuddyModule> {
    try {
      return (await (
        this.options.load ?? (() => import('@tencent-ai/agent-sdk'))
      )()) as CodeBuddyModule;
    } catch (error) {
      throw new AnyAgentError('SDK_UNAVAILABLE', `Install @tencent-ai/agent-sdk. ${String(error)}`);
    }
  }
  async listModels(signal: AbortSignal): Promise<ModelChoice[]> {
    const { query } = await this.sdk();
    if (!query)
      throw new AnyAgentError('SDK_UNAVAILABLE', 'This CodeBuddy SDK cannot list models.');
    signal.throwIfAborted();
    const silent = silentPrompt();
    const abortController = new AbortController();
    const session = query({
      prompt: silent.prompt,
      options: {
        cwd: tmpdir(),
        env: { ...this.options.env, CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: '1' },
        ...(this.options.pathToCodebuddyCode
          ? { pathToCodebuddyCode: this.options.pathToCodebuddyCode }
          : {}),
        tools: [],
        settingSources: [],
        strictMcpConfig: true,
        mcpServers: {},
        abortController,
      },
    });
    try {
      if (typeof session.accountInfo === 'function') {
        const account = object(await abortable(session.accountInfo(), signal));
        if (!string(account.userId) && !string(account.uid) && !string(account.token))
          throw new AnyAgentError(
            'AUTHENTICATION_REQUIRED',
            'Not logged in to CodeBuddy; run codebuddy and /login.',
          );
      }
      // The CLI answers with `id` and `name`, unlike the `value` its declarations name.
      return modelChoices(await abortable(session.supportedModels(), signal), (m) => ({
        id: m.value ?? m.id,
        name: m.displayName ?? m.name,
        description: m.description,
      }));
    } finally {
      silent.end();
      abortController.abort();
      const internal = session as unknown as {
        cleanup?: () => void;
        transport?: { process?: ChildProcess | null };
      };
      const closed = waitForChildClose(internal.transport?.process, this.options.exitGraceMs);
      internal.cleanup?.();
      await closed;
    }
  }
  async run(
    context: AdapterContext,
  ): Promise<{ output: string; usage?: Usage | undefined; reportedModel?: string | undefined }> {
    const sdk = await this.sdk();
    context.signal.throwIfAborted();
    let reportedModel: string | undefined;
    let output = '';
    let usage: Usage | undefined;
    let gotResult = false;
    const options: Options = {
      cwd: context.workspace,
      ...(context.model === undefined ? {} : { model: context.model }),
      env: {
        ...this.options.env,
        ...(context.llm ? externalModelEnv(context.llm) : {}),
        CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: '1',
        CODEBUDDY_CODE_DISABLE_TERMINAL_TITLE: '1',
        CODEBUDDY_PROMPT_SUGGESTION_DISABLED: '1',
        CODEBUDDY_FIRST_RUN_MCP_PREWAIT_TIMEOUT_MS: '30000',
        CODEBUDDY_DISABLE_AUTO_MEMORY: '1',
        ...(context.maxOutputTokens
          ? { CODEBUDDY_CODE_MAX_OUTPUT_TOKENS: String(context.maxOutputTokens) }
          : {}),
        // Without these, CODEBUDDY.md of the config directory and parent folders reaches the prompt.
        CODEBUDDY_DISABLE_SYSTEM_REMINDER_MD: '1',
        CODEBUDDY_DISABLE_PARENT_MEMORY: '1',
        CODEBUDDY_CODE_DISABLE_AUTO_MEMORY: '1',
      },
      ...(this.options.pathToCodebuddyCode
        ? { pathToCodebuddyCode: this.options.pathToCodebuddyCode }
        : {}),
      ...(context.options.effort
        ? { effort: context.options.effort as NonNullable<Options['effort']> }
        : {}),
      systemPrompt: context.agent.instructions,
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: {},
      includePartialMessages: true,
      permissionMode: 'default',
      hooks: {
        PreToolUse: [
          {
            timeout: 3_600_000,
            hooks: [
              async (input) =>
                input.hook_event_name === 'PreToolUse'
                  ? {
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse',
                        permissionDecision: 'deny',
                      },
                    }
                  : {},
            ],
          },
        ],
      },
      canUseTool: async () => ({ behavior: 'deny', message: 'Text-only session' }),
    };
    let session: ReturnType<CodeBuddyModule['unstable_v2_createSession']> | undefined;
    const cancel = () => {
      session?.close();
    };
    context.signal.addEventListener('abort', cancel, { once: true });
    if (context.signal.aborted) cancel();
    try {
      context.signal.throwIfAborted();
      const savedId = string(context.state.sessionId);
      session = savedId
        ? sdk.unstable_v2_resumeSession(savedId, options)
        : sdk.unstable_v2_createSession(options);
      await abortable(session.send(context.prompt), context.signal);
      for await (const message of session.stream()) {
        if ('session_id' in message && typeof message.session_id === 'string')
          context.setState({ sessionId: message.session_id });
        if (message.type === 'stream_event' && !message.parent_tool_use_id) {
          const event = object(message.event);
          const delta = object(event.delta);
          if (event.type === 'content_block_delta' && delta.type === 'text_delta')
            context.emit({ type: 'message.delta', text: string(delta.text) });
        }
        // The init message lists the whole tool catalog even when `tools` is empty.
        if (message.type === 'system' && message.subtype === 'init' && message.mcp_servers?.length)
          throw new AnyAgentError(
            'UNEXPECTED_TOOLS',
            'CodeBuddy connected MCP servers in a text-only session.',
          );
        if (message.type === 'assistant') {
          const parts = message.message.content;
          if (parts.some((p) => p.type === 'tool_use'))
            throw new AnyAgentError(
              'UNEXPECTED_TOOLS',
              'CodeBuddy requested a tool in a text-only session.',
            );
          if (!message.parent_tool_use_id && message.message.model)
            reportedModel = message.message.model;
          if (!message.parent_tool_use_id) {
            const text = parts
              .filter((p) => p.type === 'text')
              .map((p) => ('text' in p ? p.text : ''))
              .join('');
            if (text) {
              output = text;
              context.emit({ type: 'message.completed', text });
            }
          }
        }
        if (message.type === 'result') {
          gotResult = true;
          if (message.subtype !== 'success' || message.is_error)
            throw new AnyAgentError(
              'BACKEND_FAILED',
              (message.subtype === 'success' ? message.result : message.errors?.join('\n')) ||
                `CodeBuddy ${message.subtype}.`,
            );
          output = message.result;
          const turn = turnUsage(message) ?? message.usage;
          usage = {
            inputTokens:
              turn.input_tokens +
              (turn.cache_read_input_tokens ?? 0) +
              (turn.cache_creation_input_tokens ?? 0),
            outputTokens: turn.output_tokens,
          };
          usage.totalTokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
          context.emit({ type: 'usage.updated', usage });
          context.emit({ type: 'message.completed', text: output });
        }
      }
      context.signal.throwIfAborted();
      if (!gotResult)
        throw new AnyAgentError('INCOMPLETE_RESPONSE', 'CodeBuddy stream ended without a result.');
      return { output, usage, reportedModel };
    } finally {
      context.signal.removeEventListener('abort', cancel);
      session?.close();
    }
  }
}

type TokenUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
};

/** A resumed session's `result.usage` totals every turn so far; this metadata covers one turn. */
function turnUsage(message: { _meta?: unknown }): TokenUsage | undefined {
  const turn = object(object(message._meta)['codebuddy.ai/turnUsage']);
  const usage = object(object(turn.total).usage);
  return turn.scope === 'turn' &&
    typeof usage.input_tokens === 'number' &&
    typeof usage.output_tokens === 'number'
    ? (usage as TokenUsage)
    : undefined;
}

// Explicit undefined values matter: CodeBuddy merges options.env over process.env.
function externalModelEnv(service: NonNullable<AdapterContext['llm']>): NodeJS.ProcessEnv {
  return {
    CODEBUDDY_AUTH_TOKEN: undefined,
    ACC_PRODUCT_CONFIG: undefined,
    ACC_PRODUCT_CONFIG_V2: undefined,
    ACC_PRODUCT_CONFIG_V3: undefined,
    ACC_PRODUCT_CONFIG_PATH: undefined,
    CODEBUDDY_DISABLE_CUSTOM_MODELS_FILE: '1',
    CODEBUDDY_CUSTOM_HEADERS: undefined,
    CODEBUDDY_INTERNET_ENVIRONMENT: undefined,
    CODEBUDDY_API_KEY: service.apiKey,
    CODEBUDDY_BASE_URL: service.baseURL,
    CODEBUDDY_MODEL: service.model,
    CODEBUDDY_BIG_SLOW_MODEL: service.model,
    CODEBUDDY_SMALL_FAST_MODEL: service.model,
    CODEBUDDY_CODE_SUBAGENT_MODEL: service.model,
  };
}

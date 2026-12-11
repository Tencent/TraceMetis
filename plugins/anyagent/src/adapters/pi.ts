import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  CreateAgentSessionOptions,
  FileEntry,
  ResourceLoader,
} from '@earendil-works/pi-coding-agent';
import type * as PiSdkModule from '@earendil-works/pi-coding-agent';
import type {
  AdapterContext,
  AgentAdapter,
  AgentDefinition,
  JsonObject,
  ModelChoice,
  SessionOptions,
  Usage,
} from '../core/types.js';
import { AnyAgentError, object, string } from '../core/errors.js';
import { checkOptions, modelChoices } from './shared.js';

type PiSdk = typeof PiSdkModule;
type PiModelRuntime = Awaited<ReturnType<PiSdk['ModelRuntime']['create']>>;

/** Embed Pi's AgentSession with no tools; AnyAgent owns persistence. */
export class PiAdapter implements AgentAdapter {
  readonly id = 'pi';
  readonly llmProtocols = ['chat-completions', 'anthropic-messages'] as const;
  readonly capabilities = {
    outputLimit: 'result' as const,
    resume: true,
    cancellation: true,
    textStreaming: true,
    customModelEndpoint: true,
  };
  constructor(
    private options: {
      agentDir?: string;
      load?: () => Promise<unknown>;
      thinkingLevel?: () => string | undefined;
    } = {},
  ) {}
  validate(_agent: AgentDefinition, options: SessionOptions): void {
    checkOptions(options.options ?? {}, ['thinkingLevel', 'contextWindow', 'maxTokens']);
    const thinking = options.options?.thinkingLevel;
    if (
      thinking !== undefined &&
      !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(String(thinking))
    )
      throw new AnyAgentError('INVALID_OPTION', 'Unsupported Pi thinkingLevel.');
    for (const name of ['contextWindow', 'maxTokens']) {
      const value = options.options?.[name];
      if (
        value !== undefined &&
        (!options.llm || typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
      )
        throw new AnyAgentError(
          'INVALID_OPTION',
          `Pi ${name} requires an external LLM service and a positive integer.`,
        );
    }
  }
  private async sdk(): Promise<PiSdk> {
    try {
      return (await (
        this.options.load ?? (() => import('@earendil-works/pi-coding-agent'))
      )()) as PiSdk;
    } catch (error) {
      throw new AnyAgentError(
        'SDK_UNAVAILABLE',
        `Install @earendil-works/pi-coding-agent (Node.js 22.19+). ${String(error)}`,
      );
    }
  }
  /** Models whose provider has a stored login or key, as `provider/model`. */
  async listModels(signal: AbortSignal): Promise<ModelChoice[]> {
    const sdk = await this.sdk();
    signal.throwIfAborted();
    const agentDir = this.options.agentDir ?? sdk.getAgentDir();
    const runtime = await sdk.ModelRuntime.create({
      authPath: join(agentDir, 'auth.json'),
      modelsPath: join(agentDir, 'models.json'),
      allowModelNetwork: false,
      signal,
    });
    return modelChoices(await runtime.getAvailable(undefined, { signal }), (m) => ({
      id: `${string(m.provider)}/${string(m.id)}`,
      name: m.name,
      ...(typeof m.reasoning === 'boolean'
        ? {
            supportedEfforts: m.reasoning
              ? ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
              : [],
          }
        : {}),
    }));
  }
  async run(context: AdapterContext): Promise<{ output: string; usage?: Usage | undefined }> {
    const sdk = await this.sdk();
    context.signal.throwIfAborted();
    const agentDir = this.options.agentDir ?? sdk.getAgentDir();
    const modelRuntime = await sdk.ModelRuntime.create(
      context.llm
        ? {
            modelsPath: null,
            refreshOnCreate: false,
            allowModelNetwork: false,
            signal: context.signal,
            // Explicit external services never read or write Pi's stored credentials.
            credentials: {
              read: async () => undefined,
              list: async () => [],
              modify: async () => {
                throw new Error('External-service credentials are runtime-only.');
              },
              delete: async () => {},
            },
          }
        : {
            authPath: join(agentDir, 'auth.json'),
            modelsPath: join(agentDir, 'models.json'),
            allowModelNetwork: false,
            signal: context.signal,
          },
    );
    const previous = object(context.state.model);
    let model: ReturnType<PiModelRuntime['getModel']>;
    const thinkingLevel =
      string(context.options.thinkingLevel) || this.options.thinkingLevel?.() || '';
    if (context.llm) {
      modelRuntime.registerProvider('anyagent_external', {
        name: 'AnyAgent external LLM',
        baseUrl: context.llm.baseURL,
        api:
          context.llm.protocol === 'anthropic-messages'
            ? 'anthropic-messages'
            : 'openai-completions',
        models: [
          {
            id: context.llm.model,
            name: context.llm.model,
            reasoning: !!thinkingLevel && thinkingLevel !== 'off',
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            // Pi caps each request at min(maxTokens, contextWindow - prompt - 4096).
            contextWindow: Number(context.options.contextWindow ?? 128000),
            maxTokens: Number(context.options.maxTokens ?? context.maxOutputTokens ?? 16384),
          },
        ],
      });
      await modelRuntime.setRuntimeApiKey('anyagent_external', context.llm.apiKey, {
        signal: context.signal,
      });
      model = modelRuntime.getModel('anyagent_external', context.llm.model);
    } else if (context.model) {
      // Provider-qualified IDs remain unambiguous even when model IDs contain '/'.
      model = modelRuntime.getModels().find((m) => `${m.provider}/${m.id}` === context.model);
      if (!model) {
        const matches = modelRuntime.getModels().filter((m) => m.id === context.model);
        if (matches.length === 1) model = matches[0];
      }
      if (!model)
        throw new AnyAgentError(
          'UNKNOWN_MODEL',
          `Pi model "${context.model}" is unknown or ambiguous. Use provider/model from Pi's catalog or select an LLM service.`,
        );
    } else if (previous.provider && previous.id) {
      model = modelRuntime.getModel(string(previous.provider), string(previous.id));
      if (!model)
        throw new AnyAgentError(
          'MODEL_UNAVAILABLE',
          'The saved Pi model is unavailable. Restore its provider configuration or start a new session.',
        );
    }
    const entries = context.state.entries;
    if (entries !== undefined && (context.state.piVersion !== 1 || !Array.isArray(entries)))
      throw new AnyAgentError(
        'INVALID_STATE',
        'Unsupported Pi session state. Start a new session.',
      );
    const manager = sdk.SessionManager.inMemory(
      context.workspace,
      undefined,
      entries as unknown as FileEntry[] | undefined,
    );
    const resourceLoader: ResourceLoader = {
      getExtensions: () => ({ extensions: [], errors: [], runtime: sdk.createExtensionRuntime() }),
      getSkills: () => ({ skills: [], diagnostics: [] }),
      getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => context.agent.instructions,
      getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: () => [],
      getAppendSystemPromptSources: () => [],
      extendResources: () => {},
      reload: async () => {},
    };
    // Read only model preferences; do not load project extensions, skills or commands.
    let defaults: Record<string, unknown> = {};
    if (!context.llm) {
      try {
        defaults = object(JSON.parse(await readFile(join(agentDir, 'settings.json'), 'utf8')));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    const { session } = await sdk.createAgentSession({
      cwd: context.workspace,
      agentDir,
      modelRuntime,
      ...(model ? { model } : {}),
      thinkingLevel: (thinkingLevel || 'off') as NonNullable<
        CreateAgentSessionOptions['thinkingLevel']
      >,
      sessionManager: manager,
      resourceLoader,
      customTools: [],
      noTools: 'all',
      tools: [],
      settingsManager: sdk.SettingsManager.inMemory({
        ...(typeof defaults.defaultProvider === 'string'
          ? { defaultProvider: defaults.defaultProvider }
          : {}),
        ...(typeof defaults.defaultModel === 'string'
          ? { defaultModel: defaults.defaultModel }
          : {}),
        compaction: { enabled: false },
        retry: { enabled: false, provider: { maxRetries: 0 } },
        cacheWarming: 'off',
      }),
    });
    let disposed = false;
    const save = () => {
      if (disposed) return;
      const entries = structuredClone([manager.getHeader()!, ...manager.getEntries()]);
      for (const entry of entries) {
        if (
          context.llm &&
          entry.type === 'message' &&
          entry.message.role === 'assistant' &&
          entry.message.errorMessage
        )
          entry.message.errorMessage = entry.message.errorMessage
            .split(context.llm.apiKey)
            .join('[REDACTED]');
      }
      context.setState(
        JSON.parse(
          JSON.stringify({
            piVersion: 1,
            entries,
            model: session.model
              ? { provider: session.model.provider, id: session.model.id }
              : undefined,
          }),
        ) as JsonObject,
      );
    };
    let output = '';
    let failure: string | undefined;
    let completedAssistant = false;
    const usage: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    const unsubscribe = session.subscribe((event) => {
      if (
        event.type === 'tool_execution_start' ||
        event.type === 'tool_execution_end' ||
        (event.type === 'message_end' &&
          event.message.role === 'assistant' &&
          event.message.content.some((part) => part.type === 'toolCall'))
      ) {
        failure = 'Pi requested a tool in a text-only session.';
        void session.abort().catch(() => {});
        return;
      }
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta')
        context.emit({ type: 'message.delta', text: event.assistantMessageEvent.delta });
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        const message = event.message;
        output = message.content
          .filter((c) => c.type === 'text')
          .map((c) => c.text)
          .join('');
        context.emit({ type: 'message.completed', text: output });
        if (['error', 'aborted', 'length'].includes(message.stopReason))
          failure ??= message.errorMessage || `Pi response stopped with ${message.stopReason}.`;
        completedAssistant = message.stopReason === 'stop';
        usage.inputTokens! +=
          message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
        usage.outputTokens! += message.usage.output;
        usage.totalTokens! += message.usage.totalTokens;
        context.emit({ type: 'usage.updated', usage: { ...usage } });
      }
      // Pi appends message_end entries after notifying listeners.
      if (event.type === 'message_end' || event.type === 'agent_settled') queueMicrotask(save);
    });
    const cancel = () => {
      void session.abort().catch(() => {});
    };
    context.signal.addEventListener('abort', cancel, { once: true });
    try {
      context.signal.throwIfAborted();
      if (!session.model)
        throw new AnyAgentError(
          'MISSING_MODEL',
          'No usable Pi model. Run pi and /login, select --model provider/model, or configure --llm.',
        );
      save();
      await session
        .prompt(context.prompt, { expandPromptTemplates: false })
        .catch((error: unknown) => {
          if (failure) throw new AnyAgentError('BACKEND_FAILED', failure);
          throw error;
        });
      context.signal.throwIfAborted();
      if (failure) throw new AnyAgentError('BACKEND_FAILED', failure);
      if (!completedAssistant)
        throw new AnyAgentError('INCOMPLETE_RESPONSE', 'Pi did not finish an assistant response.');
      return { output, usage };
    } finally {
      context.signal.removeEventListener('abort', cancel);
      unsubscribe();
      try {
        save();
      } finally {
        disposed = true;
        session.dispose();
      }
    }
  }
}

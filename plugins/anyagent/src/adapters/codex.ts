import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AdapterContext,
  AgentAdapter,
  AgentDefinition,
  ModelChoice,
  SessionOptions,
  Usage,
} from '../core/types.js';
import { AnyAgentError, abortable, object, string } from '../core/errors.js';
import {
  checkOptions,
  matchModelChoice,
  mergeModelChoices,
  modelChoices,
  resolveModelEffort,
} from './shared.js';
import { readCodexLocalCatalog, type CodexLocalCatalog } from './codex-catalog.js';
import { JsonRpcProcess } from './jsonrpc.js';

// Codex loads these from CODEX_HOME and has no switch that turns them off.
const USER_INSTRUCTION_FILES = ['AGENTS.md', 'AGENTS.override.md'];

const readOptional = (path: string) =>
  readFile(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });

/** Codex merges `mcp_servers`, so the copy the child reads simply has those tables removed. */
function configWithoutMcpServers(text: string): string {
  const kept: string[] = [];
  let skipping = false;
  for (const line of text.split('\n')) {
    if (/^\s*\[/.test(line)) skipping = /^\s*\[\s*mcp_servers(\]|\.)/.test(line);
    if (skipping || /^\s*mcp_servers\./.test(line)) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

/**
 * A fixed Codex home with only the user's login and a config that has no MCP servers.
 * Codex keeps its own session files here, so `thread/resume` survives the next run.
 */
async function isolatedCodexHome(userHome: string): Promise<string> {
  const home = join(homedir(), '.tracemetis', 'agents', 'codex', 'home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  await Promise.all(
    (await readdir(home)).flatMap((name) => {
      if (name === 'auth.json' || name === 'config.toml') return [];
      const dest = join(home, name);
      // Drop instruction files and symlinks left by an older build. Keep real session files.
      if (USER_INSTRUCTION_FILES.includes(name)) return [rm(dest, { force: true })];
      return [
        readlink(dest).then(
          () => rm(dest, { force: true }),
          () => undefined,
        ),
      ];
    }),
  );
  const auth = join(userHome, 'auth.json');
  const authLink = join(home, 'auth.json');
  if ((await readOptional(auth)) === null) await rm(authLink, { force: true });
  else if ((await readlink(authLink).catch(() => '')) !== auth)
    await replace(authLink, (temporary) => symlink(auth, temporary));
  const configDest = join(home, 'config.toml');
  const config = await readOptional(join(userHome, 'config.toml'));
  if (!config) await rm(configDest, { force: true });
  else {
    const text = configWithoutMcpServers(config.toString());
    const current = await lstat(configDest).catch(() => undefined);
    if (!current?.isFile() || (await readFile(configDest, 'utf8')) !== text)
      await replace(configDest, (temporary) =>
        writeFile(temporary, text, { mode: 0o600, flag: 'wx' }),
      );
  }
  return home;
}

/**
 * Replaces `path` with what `create` makes at a temporary path. Each run prepares the home again,
 * so it must not remove anything: sandboxed agent shells may guard every deletion. A rename also
 * replaces a symlink at `path` instead of writing through it to the user's own files.
 */
async function replace(path: string, create: (temporary: string) => Promise<void>) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await create(temporary);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** A token refresh that renames auth.json replaces the link; copy it back unless the user's login moved on. */
async function keepRotatedLogin(userHome: string, home: string, original: Buffer | null) {
  const [updated, current] = await Promise.all([
    readOptional(join(home, 'auth.json')),
    readOptional(join(userHome, 'auth.json')),
  ]);
  if (!original || !updated || !current || updated.equals(current) || !current.equals(original))
    return;
  const temporary = join(userHome, `.auth.json.${randomUUID()}.tmp`);
  await writeFile(temporary, updated, { mode: 0o600 });
  await rename(temporary, join(userHome, 'auth.json'));
}

export class CodexAdapter implements AgentAdapter {
  readonly id = 'codex';
  readonly llmProtocols = ['responses'] as const;
  readonly capabilities = {
    outputLimit: 'result' as const,
    resume: true,
    cancellation: true,
    textStreaming: true,
    customModelEndpoint: true,
  };
  private cachedModels?: ModelChoice[] | null;
  constructor(
    private processOptions: {
      command?: string;
      args?: string[];
      env?: NodeJS.ProcessEnv;
      effort?: () => string | undefined;
      fallbackEffort?: () => string | undefined;
    } = {},
  ) {}
  validate(_agent: AgentDefinition, options: SessionOptions): void {
    checkOptions(options.options ?? {}, ['effort']);
    if (
      options.options?.effort !== undefined &&
      !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(
        String(options.options.effort),
      )
    ) {
      throw new AnyAgentError('INVALID_OPTION', 'Unsupported Codex reasoning effort.');
    }
  }
  /** The app-server process for a run; it sees the user's login but not their instructions or MCP. */
  private async open(cwd: string, env: NodeJS.ProcessEnv, args: string[]) {
    const userHome = env.CODEX_HOME || join(homedir(), '.codex');
    const [original, home] = await Promise.all([
      readOptional(join(userHome, 'auth.json')),
      isolatedCodexHome(userHome),
    ]);
    const rpc = new JsonRpcProcess(
      this.processOptions.command ?? 'codex',
      [...(this.processOptions.args ?? ['app-server', '--listen', 'stdio://']), ...args],
      cwd,
      { ...env, CODEX_HOME: home },
    );
    return {
      rpc,
      close: async () => {
        try {
          await rpc.close();
        } finally {
          await keepRotatedLogin(userHome, home, original);
        }
      },
    };
  }
  private async fetchModels(
    rpc: JsonRpcProcess,
    signal: AbortSignal,
    includeHidden: boolean,
  ): Promise<ModelChoice[]> {
    const ask = (method: string, params: unknown) =>
      abortable(rpc.request(method, params, 30_000), signal);
    const rows: unknown[] = [];
    let cursor: string | undefined;
    // A server that repeats its cursor must not keep the list open forever.
    for (let page = 0; page < 20; page++) {
      const result = object(await ask('model/list', cursor ? { cursor } : {}));
      if (Array.isArray(result.data)) rows.push(...result.data);
      cursor = string(result.nextCursor) || undefined;
      if (!cursor) break;
    }
    return modelChoices(
      includeHidden ? rows : rows.filter((m) => object(m).hidden !== true),
      (m) => ({
        id: m.model ?? m.id,
        name: m.displayName,
        description: m.description,
        isDefault: m.isDefault,
        supportedEfforts:
          m.supportedReasoningEfforts ?? m.supported_reasoning_levels ?? m.supportedEfforts,
        defaultEffort: m.defaultReasoningEffort ?? m.default_reasoning_level ?? m.defaultEffort,
      }),
    );
  }
  private async discoverModelCapabilities(
    rpc: JsonRpcProcess,
    signal: AbortSignal,
  ): Promise<ModelChoice[] | undefined> {
    if (this.cachedModels !== undefined) return this.cachedModels ?? undefined;
    const env = this.processOptions.env ?? process.env;
    const [{ catalog }, live] = await Promise.all([
      readCodexLocalCatalog(env).catch(() => ({
        catalog: { defaultEfforts: [], models: [] } as CodexLocalCatalog,
        hasConfigFile: false,
      })),
      this.fetchModels(rpc, signal, true).then(
        (models) => ({ ok: true as const, models }),
        (error: unknown) => {
          if (signal.aborted) throw error;
          return { ok: false as const, models: [] as ModelChoice[] };
        },
      ),
    ]);
    if (!live.ok && !catalog.models.length) {
      this.cachedModels = null;
      return undefined;
    }
    this.cachedModels = mergeModelChoices(
      live.models,
      catalog.models,
      catalog.defaultModel,
      undefined,
      catalog.defaultEffort,
    );
    return this.cachedModels;
  }
  async listModels(signal: AbortSignal): Promise<ModelChoice[]> {
    signal.throwIfAborted();
    const rpc = new JsonRpcProcess(
      this.processOptions.command ?? 'codex',
      [...(this.processOptions.args ?? ['app-server', '--listen', 'stdio://'])],
      tmpdir(),
      this.processOptions.env ?? process.env,
    );
    const ask = (method: string, params: unknown) =>
      abortable(rpc.request(method, params, 30_000), signal);
    try {
      await ask('initialize', {
        clientInfo: { name: 'anyagent', title: 'AnyAgent', version: '0.1.0' },
        capabilities: {},
      });
      rpc.notify('initialized');
      return await this.fetchModels(rpc, signal, false);
    } finally {
      await rpc.close();
    }
  }
  async run(
    context: AdapterContext,
  ): Promise<{ output: string; usage?: Usage | undefined; reportedModel?: string | undefined }> {
    // The server checks its active provider before starting or resuming each turn.
    const externalProvider = context.llm
      ? {
          name: 'AnyAgent external LLM',
          base_url: context.llm.baseURL,
          env_key: 'ANYAGENT_LLM_API_KEY',
          wire_api: 'responses',
          requires_openai_auth: false,
          request_max_retries: 0,
          stream_max_retries: 0,
        }
      : undefined;
    const providerArgs: string[] = [];
    if (externalProvider) {
      providerArgs.push('-c', 'model_provider="anyagent_external"');
      for (const [key, value] of Object.entries(externalProvider))
        providerArgs.push(
          '-c',
          'model_providers.anyagent_external.' + key + '=' + JSON.stringify(value),
        );
    }
    const child = await this.open(
      context.workspace,
      {
        ...(this.processOptions.env ?? process.env),
        ...(context.llm ? { ANYAGENT_LLM_API_KEY: context.llm.apiKey } : {}),
      },
      providerArgs,
    );
    const { rpc } = child;
    let threadId = '';
    let turnId = '';
    let output = '';
    let usage: Usage | undefined;
    let complete!: (turn: Record<string, unknown>) => void;
    let fail!: (error: Error) => void;
    const completion = new Promise<Record<string, unknown>>((resolve, reject) => {
      complete = resolve;
      fail = reject;
    });
    // A process can fail during initialize, before completion is awaited.
    void completion.catch(() => {});
    const removeFatal = rpc.onFatal(fail);
    const removeNotifications = rpc.onNotification((method, params) => {
      if (params.threadId && threadId && params.threadId !== threadId) return;
      if (method === 'turn/started') turnId = string(object(params.turn).id);
      if (method === 'item/agentMessage/delta') {
        const text = string(params.delta);
        context.emit({ type: 'message.delta', text });
      }
      if (method === 'item/started' || method === 'item/completed') {
        const item = object(params.item);
        const kind = string(item.type);
        if (!['agentMessage', 'userMessage', 'reasoning'].includes(kind)) {
          fail(
            new AnyAgentError(
              'UNEXPECTED_TOOL',
              'Unexpected Codex item in text-only mode: ' + kind,
            ),
          );
          return;
        }
        if (kind === 'agentMessage' && method === 'item/completed') {
          output = string(item.text);
          context.emit({ type: 'message.completed', text: output });
        }
      }
      if (method === 'thread/tokenUsage/updated') {
        const last = object(object(params.tokenUsage).last);
        usage = {};
        for (const key of ['inputTokens', 'outputTokens', 'totalTokens'] as const)
          if (typeof last[key] === 'number') usage[key] = last[key];
        context.emit({ type: 'usage.updated', usage });
      }
      if (method === 'turn/completed') complete(object(params.turn));
      if (method === 'error' && params.willRetry !== true)
        fail(
          new AnyAgentError(
            'BACKEND_FAILED',
            string(object(params.error).message) || 'Codex failed.',
          ),
        );
    });
    rpc.onRequest = async (method) => {
      const err = new AnyAgentError(
        'UNEXPECTED_INTERACTION',
        'Codex requested ' + method + ' in text-only mode.',
      );
      fail(err);
      throw err;
    };
    const cancel = () => {
      if (threadId && turnId)
        void rpc.request('turn/interrupt', { threadId, turnId }, 1500).catch(() => {});
    };
    context.signal.addEventListener('abort', cancel, { once: true });
    try {
      await abortable(
        rpc.request('initialize', {
          clientInfo: { name: 'anyagent', title: 'AnyAgent', version: '0.1.0' },
          capabilities: { experimentalApi: true },
        }),
        context.signal,
      );
      rpc.notify('initialized');
      const savedId = string(context.state.threadId);
      const parameters = {
        cwd: context.workspace,
        baseInstructions: context.agent.instructions,
        ...(savedId
          ? {}
          : {
              environments: [],
              dynamicTools: [],
              selectedCapabilityRoots: [],
              allowProviderModelFallback: false,
            }),
        runtimeWorkspaceRoots: [context.workspace],
        model: context.model,
        ...(context.llm ? { modelProvider: 'anyagent_external' } : {}),
        developerInstructions: context.agent.instructions,
        approvalPolicy: 'untrusted',
        approvalsReviewer: 'user',
        sandbox: 'read-only',
        config: {
          ...(externalProvider ? { model_providers: { anyagent_external: externalProvider } } : {}),
          mcp_servers: {},
          project_doc_max_bytes: 0,
          features: {
            plugins: false,
            hooks: false,
            plugin_hooks: false,
            skip_host_skill_discovery: true,
            omit_skill_descriptions: true,
            memories: false,
            skill_search: false,
            tool_suggest: false,
            code_mode: false,
            code_mode_host: false,
            browser_use: false,
            image_generation: false,
            unified_exec: false,
            multi_agent_v2: false,
            shell_tool: false,
            multi_agent: false,
            apps: false,
          },
          web_search: 'disabled',
        },
        ...(savedId ? { threadId: savedId } : {}),
      };
      const started = object(
        await abortable(
          rpc.request(savedId ? 'thread/resume' : 'thread/start', parameters),
          context.signal,
        ),
      );
      threadId = string(object(started.thread).id);
      if (!threadId) throw new AnyAgentError('PROTOCOL_ERROR', 'Codex did not return a thread ID.');
      if (!Array.isArray(started.instructionSources) || started.instructionSources.length)
        throw new AnyAgentError(
          'UNEXPECTED_CONTEXT',
          Array.isArray(started.instructionSources)
            ? 'Codex loaded instruction files in text-only mode: ' +
                started.instructionSources.join(', ')
            : 'Codex did not confirm an empty instruction source list.',
        );
      const servers = object(
        await abortable(
          rpc.request('mcpServerStatus/list', { threadId, limit: 1 }),
          context.signal,
        ),
      );
      if (!Array.isArray(servers.data) || servers.data.length || servers.nextCursor)
        throw new AnyAgentError(
          'UNEXPECTED_TOOLS',
          'Codex has configured MCP servers in text-only mode' +
            (Array.isArray(servers.data) && servers.data.length
              ? ': ' + servers.data.map((row) => string(object(row).name) || 'unnamed').join(', ')
              : '.'),
        );
      context.setState({ threadId });
      const requestedEffort =
        string(context.options.effort) || this.processOptions.effort?.() || '';
      let turnEffort = requestedEffort;
      if (turnEffort && !context.llm) {
        const models = await this.discoverModelCapabilities(rpc, context.signal);
        const matched = matchModelChoice(models, string(started.model), context.model);
        const fallbackEffort =
          context.options.effort !== undefined ? undefined : this.processOptions.fallbackEffort?.();
        turnEffort = resolveModelEffort(turnEffort, matched, fallbackEffort) ?? '';
      }
      const startedTurn = object(
        await abortable(
          rpc.request('turn/start', {
            threadId,
            environments: [],
            input: [{ type: 'text', text: context.prompt }],
            ...(turnEffort ? { effort: turnEffort } : {}),
          }),
          context.signal,
        ),
      );
      turnId = string(object(startedTurn.turn).id) || turnId;
      const turn = await abortable(completion, context.signal);
      context.signal.throwIfAborted();
      if (turn.status !== 'completed')
        throw new AnyAgentError(
          'BACKEND_FAILED',
          string(object(turn.error).message) || `Codex turn ${String(turn.status)}.`,
        );
      return { output, usage, reportedModel: string(started.model) || undefined };
    } finally {
      context.signal.removeEventListener('abort', cancel);
      removeNotifications();
      removeFatal();
      await child.close();
    }
  }
}

import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLIENT_EFFORTS,
  listAgentModels,
  type AgentCall,
  type AgentClient,
  type ModelChoice,
} from '@tracemetis/model-anyagent';
import {
  HostError,
  type AgentModelsResult,
  type AuthSource,
  type HealthState,
  type RuntimeState,
} from '@tracemetis/web';
import { AGENT_CLIENTS, EFFORTS, type ProviderConfig } from './config.js';
import { listModels, type AgentModelLister } from './config-editor.js';
import {
  parseCliHelpEfforts,
  readClaudeLocalCatalog,
  readCodexLocalCatalog,
} from './harness-probe.js';

/** Agents whose login the service shows. */
export const HEALTH_AGENTS = AGENT_CLIENTS;
export type HealthAgent = (typeof HEALTH_AGENTS)[number];

export type Probe = {
  readonly state: HealthState;
  readonly detail: string;
  readonly runtime?: RuntimeState;
  readonly authSource?: AuthSource;
  readonly probeSource?: string;
  readonly defaultModel?: string;
};

export interface HealthProbes {
  agent(client: HealthAgent): Promise<Probe>;
  provider(provider: ProviderConfig): Promise<Probe>;
  /** The command that installs an agent, when the service can run it. */
  installCommand?(client: HealthAgent): string | undefined;
  /** Runs `installCommand`; rejects with what the command said when it fails. */
  install?(client: HealthAgent, signal: AbortSignal): Promise<void>;
  /** The command that signs in to an agent through the browser, when the service can run it. */
  loginCommand?(client: HealthAgent): string | undefined;
  /** Runs `loginCommand` until the sign-in ends; `onSignInUrl` gets the page it opened. */
  logIn?(
    client: HealthAgent,
    onSignInUrl: (url: string) => void,
    signal: AbortSignal,
  ): Promise<void>;
}

/** How a model call of an analysis in this process ended. */
export type CallOutcome = {
  readonly client: AgentClient;
  /** Set when the call went to a configured provider instead of the agent's own login. */
  readonly provider?: string | undefined;
  readonly status: AgentCall['status'];
  readonly failure?: NonNullable<AgentCall['failure']>['code'] | undefined;
};

const observers = new Set<(outcome: CallOutcome) => void>();

export function observeModelCalls(observer: (outcome: CallOutcome) => void): () => void {
  observers.add(observer);
  return () => observers.delete(observer);
}

export function reportModelCall(outcome: CallOutcome): void {
  for (const observer of observers) {
    try {
      observer(outcome);
    } catch {
      // Status display must never fail an analysis.
    }
  }
}

const CHECK_TIMEOUT_MS = 10_000;

function run(command: string, args: string[]) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; missing: boolean }>(
    (resolve) => {
      execFile(
        command,
        args,
        { timeout: CHECK_TIMEOUT_MS, maxBuffer: 64 * 1024 },
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === 'number' ? error.code : null) : 0;
          resolve({
            code,
            stdout: String(stdout),
            stderr: String(stderr),
            missing: error?.code === 'ENOENT',
          });
        },
      );
    },
  );
}

/** Agents installed with `npm install -g`, and the command each puts in npm's global folder. */
const NPM_AGENTS: Partial<Record<HealthAgent, { readonly pkg: string; readonly command: string }>> =
  {
    claude: { pkg: '@anthropic-ai/claude-code', command: 'claude' },
    codex: { pkg: '@openai/codex', command: 'codex' },
  };

async function executable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The PATH folder `name` runs from, if any. */
async function pathFolder(name: string): Promise<string | undefined> {
  for (const dir of (process.env.PATH ?? '').split(delimiter))
    if (dir && (await executable(join(dir, name)))) return dir;
  return undefined;
}

/** The folder `npm install -g` puts commands in. */
async function npmGlobalBin(): Promise<string | undefined> {
  const result = await run('npm', ['prefix', '-g']);
  const prefix = result.code === 0 ? result.stdout.trim() : '';
  if (!prefix) return undefined;
  return process.platform === 'win32' ? prefix : join(prefix, 'bin');
}

/** Where npm installed `command` when no PATH folder has it. */
async function offPath(command: string): Promise<string | undefined> {
  const bin = await npmGlobalBin();
  return bin && (await executable(join(bin, command))) ? bin : undefined;
}

/**
 * Makes an npm-installed command run from any terminal. npm's global folder is not always on
 * PATH, as when `npm` itself is a link into a Node folder; then the command is linked next to
 * the `npm` that PATH finds.
 */
async function exposeNpmCommand(command: string): Promise<void> {
  if (await pathFolder(command)) return;
  const bin = await offPath(command);
  if (!bin) throw new Error(`npm did not install the ${command} command`);
  const npmDir = await pathFolder('npm');
  const notOnPath = `${command} is installed in ${bin}, which is not on PATH`;
  if (!npmDir || process.platform === 'win32')
    throw new Error(`${notOnPath}; add that folder to PATH`);
  try {
    await symlink(join(bin, command), join(npmDir, command));
  } catch (error) {
    throw new Error(
      `${notOnPath}, and linking it into ${npmDir} failed (${(error as Error).message}); add ${bin} to PATH`,
      { cause: error },
    );
  }
}

/** Why an npm agent's command is missing: not installed, or installed off PATH. */
async function npmMissing(command: string): Promise<Probe> {
  const bin = await offPath(command);
  return {
    state: 'missing',
    runtime: 'missing',
    authSource: 'none',
    detail: bin
      ? `The ${command} command is installed in ${bin}, which is not on PATH`
      : `The ${command} command is not installed`,
  };
}

const AUTH_METHODS: Record<string, string> = {
  oauth_token: 'Claude account',
  api_key: 'API key',
};

/** Reads only local credentials; neither command calls a model. */
async function agentLogin(client: HealthAgent): Promise<Probe> {
  if (client === 'claude') {
    const { catalog } = await readClaudeLocalCatalog(null);
    if (catalog.hasLocalAuth && catalog.authSource && catalog.authDetail) {
      return {
        state: 'ok',
        runtime: 'ready',
        authSource: catalog.authSource,
        probeSource: catalog.authSource === 'local-config' ? '~/.claude/settings.json' : 'env',
        ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
        detail: catalog.authDetail,
      };
    }
    const result = await run('claude', ['auth', 'status', '--json']);
    if (result.missing) {
      const bin = await offPath('claude');
      return {
        state: 'missing',
        runtime: 'ready',
        authSource: 'none',
        probeSource: 'claude CLI',
        detail: bin
          ? `The claude command is installed in ${bin}, which is not on PATH`
          : 'The claude command is not installed',
      };
    }
    let status: { loggedIn?: unknown; authMethod?: unknown } | undefined;
    try {
      status = JSON.parse(result.stdout) as typeof status;
    } catch {
      status = undefined;
    }
    if (typeof status?.loggedIn !== 'boolean')
      return {
        state: 'unknown',
        runtime: 'ready',
        probeSource: 'claude auth status',
        detail: 'claude auth status gave no answer',
      };
    if (!status.loggedIn)
      return {
        state: 'down',
        runtime: 'ready',
        authSource: 'none',
        probeSource: 'claude auth status',
        detail: 'Not logged in; run claude auth login or configure ~/.claude/settings.json',
      };
    const method = typeof status.authMethod === 'string' ? status.authMethod : '';
    return {
      state: 'ok',
      runtime: 'ready',
      authSource: method === 'api_key' ? 'env' : 'official',
      probeSource: 'claude auth status',
      ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
      detail: `Logged in (${AUTH_METHODS[method] ?? (method || 'login')})`,
    };
  }
  if (client === 'pi') return piLogin();
  if (client === 'cursor') return cursorLogin();
  if (client === 'codebuddy') return codebuddyLogin();
  if (client === 'antigravity') return antigravityLogin();
  if (!(await pathFolder('codex'))) return npmMissing('codex');
  const { catalog } = await readCodexLocalCatalog();
  if (catalog.provider) {
    const providerName = catalog.provider.name ?? catalog.provider.id;
    if (catalog.provider.envKey && !process.env[catalog.provider.envKey]?.trim()) {
      return {
        state: 'down',
        runtime: 'ready',
        authSource: 'none',
        probeSource: '~/.codex/config.toml',
        detail: `Local provider "${providerName}" needs environment variable ${catalog.provider.envKey}`,
      };
    }
    if (catalog.provider.requiresOpenaiAuth !== true) {
      return {
        state: 'ok',
        runtime: 'ready',
        authSource: 'local-config',
        probeSource: '~/.codex/config.toml',
        ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
        detail: `Configured via local provider (${providerName})`,
      };
    }
  }
  const result = await run('codex', ['login', 'status']);
  if (result.missing) return npmMissing('codex');
  const said = (result.stdout + '\n' + result.stderr)
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('WARNING'));
  if (result.code === 0)
    return {
      state: 'ok',
      runtime: 'ready',
      authSource: 'official',
      probeSource: 'codex login status',
      ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
      detail: said ?? 'Logged in',
    };
  if (process.env.OPENAI_API_KEY?.trim())
    return {
      state: 'ok',
      runtime: 'ready',
      authSource: 'env',
      probeSource: 'env',
      ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
      detail: 'Configured via OPENAI_API_KEY',
    };
  if (result.code === null)
    return {
      state: 'unknown',
      runtime: 'ready',
      probeSource: 'codex login status',
      detail: 'codex login status gave no answer',
    };
  return {
    state: 'down',
    runtime: 'ready',
    authSource: 'none',
    probeSource: 'codex login status',
    detail: 'Not logged in; run codex login or configure ~/.codex/config.toml',
  };
}

const CURSOR_SOURCES: Record<string, string> = {
  env: 'CURSOR_API_KEY',
  file: 'CURSOR_API_KEY_FILE',
  'service-account': 'service account',
  stored: 'agent-sdk login',
};

/** Asks Cursor whose the local credential is; no agent runs. The email is never shown. */
async function cursorLogin(): Promise<Probe> {
  const bin = agentSdkBin();
  if (!bin)
    return {
      state: 'missing',
      runtime: 'missing',
      authSource: 'none',
      detail: 'The Cursor Agent SDK is not installed',
    };
  const result = await run(process.execPath, [bin, 'whoami', '--json']);
  let answer: { credentialSource?: unknown; error?: { message?: unknown } } | undefined;
  try {
    answer = JSON.parse(result.stdout) as typeof answer;
  } catch {
    answer = undefined;
  }
  if (result.code === 0 && typeof answer?.credentialSource === 'string')
    return {
      state: 'ok',
      runtime: 'ready',
      authSource: answer.credentialSource === 'env' ? 'env' : 'official',
      probeSource: 'agent-sdk whoami',
      detail: `Signed in (${CURSOR_SOURCES[answer.credentialSource] ?? answer.credentialSource})`,
    };
  const said = `${String(answer?.error?.message ?? '')}\n${result.stderr}`;
  if (/not signed in/i.test(said))
    return {
      state: 'down',
      runtime: 'ready',
      authSource: 'none',
      probeSource: 'agent-sdk whoami',
      detail: 'Not signed in; run npx agent-sdk login',
    };
  if (/did not authenticate/i.test(said))
    return {
      state: 'down',
      runtime: 'ready',
      authSource: 'none',
      probeSource: 'agent-sdk whoami',
      detail: 'Cursor refused the stored credential; sign in again',
    };
  return {
    state: 'unknown',
    runtime: 'ready',
    probeSource: 'agent-sdk whoami',
    detail: 'agent-sdk whoami gave no answer',
  };
}

/** Lists the models whose Pi providers have a login or key; no turn or network call runs. */
async function piLogin(): Promise<Probe> {
  try {
    const models = await listAgentModels('pi', AbortSignal.timeout(CHECK_TIMEOUT_MS));
    if (!models.length)
      return {
        state: 'down',
        runtime: 'ready',
        authSource: 'none',
        probeSource: 'pi SDK',
        detail: 'Not logged in; run pi and /login',
      };
    const defaultModel = models.find((m) => m.isDefault)?.id;
    return {
      state: 'ok',
      runtime: 'ready',
      authSource: 'local-config',
      probeSource: 'pi SDK',
      ...(defaultModel ? { defaultModel } : {}),
      detail: `Logged in; lists ${models.length} models`,
    };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'SDK_UNAVAILABLE')
      return {
        state: 'missing',
        runtime: 'missing',
        authSource: 'none',
        detail: 'The Pi SDK is not installed',
      };
    return {
      state: 'unknown',
      runtime: 'ready',
      probeSource: 'pi SDK',
      detail: 'Pi could not check its credentials',
    };
  }
}

/** Asks the CodeBuddy SDK for the local account and its models; no turn starts. */
async function codebuddyLogin(): Promise<Probe> {
  try {
    const models = await listAgentModels('codebuddy', AbortSignal.timeout(CHECK_TIMEOUT_MS));
    if (!models.length)
      return {
        state: 'down',
        runtime: 'ready',
        authSource: 'none',
        probeSource: 'codebuddy SDK',
        detail: 'Not logged in; run codebuddy and /login',
      };
    const defaultModel = models.find((m) => m.isDefault)?.id;
    return {
      state: 'ok',
      runtime: 'ready',
      authSource: process.env.CODEBUDDY_API_KEY?.trim() ? 'env' : 'official',
      probeSource: 'codebuddy SDK',
      ...(defaultModel ? { defaultModel } : {}),
      detail: `Logged in; lists ${models.length} models`,
    };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'SDK_UNAVAILABLE')
      return {
        state: 'missing',
        runtime: 'missing',
        authSource: 'none',
        detail: 'The CodeBuddy SDK is not installed',
      };
    if (code === 'AUTHENTICATION_REQUIRED')
      return {
        state: 'down',
        runtime: 'ready',
        authSource: 'none',
        probeSource: 'codebuddy SDK',
        detail: 'Not logged in; run codebuddy and /login',
      };
    return {
      state: 'unknown',
      runtime: 'ready',
      probeSource: 'codebuddy SDK',
      detail: 'CodeBuddy gave no answer',
    };
  }
}

/** Lists the models of the Antigravity account, which needs its sign-in; no turn starts. */
async function antigravityLogin(): Promise<Probe> {
  try {
    const models = await listAgentModels('antigravity', AbortSignal.timeout(CHECK_TIMEOUT_MS));
    const defaultModel = models.find((m) => m.isDefault)?.id;
    return {
      state: 'ok',
      runtime: 'ready',
      authSource: 'official',
      probeSource: 'agy models',
      ...(defaultModel ? { defaultModel } : {}),
      detail: `Signed in; lists ${models.length} models`,
    };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'SDK_UNAVAILABLE')
      return {
        state: 'missing',
        runtime: 'missing',
        authSource: 'none',
        detail: 'The agy command is not installed',
      };
    if (code === 'BACKEND_FAILED')
      return {
        state: 'down',
        runtime: 'ready',
        authSource: 'none',
        probeSource: 'agy models',
        detail: 'Not signed in; run agy',
      };
    return {
      state: 'unknown',
      runtime: 'ready',
      probeSource: 'agy models',
      detail: 'agy models gave no answer',
    };
  }
}

/**
 * The models of the key Cursor runs use, as `Cursor.models.list` rows. Agent SDK does not export
 * its key resolver, but only it knows the order of the key sources and where `agent-sdk login`
 * stores its key. The key is never shown.
 */
export async function cursorAccountModels(): Promise<unknown> {
  const failure = (code: string, message: string) => Object.assign(new Error(message), { code });
  let resolveApiKey: () => Promise<{ apiKey: string } | undefined>;
  let sdk: { Cursor: { models: { list(options: { apiKey: string }): Promise<unknown> } } };
  try {
    const base = import.meta.resolve('@grok/agent-sdk');
    ({ resolveApiKey } = (await import(new URL('internal/cursor/credentials.js', base).href)) as {
      resolveApiKey: typeof resolveApiKey;
    });
    sdk = createRequire(base)('@cursor/sdk') as typeof sdk;
  } catch {
    throw failure('SDK_UNAVAILABLE', 'The Cursor Agent SDK is not installed');
  }
  const key = await resolveApiKey();
  if (!key)
    throw failure('AUTHENTICATION_REQUIRED', 'Not signed in to Cursor; run npx agent-sdk login');
  return sdk.Cursor.models.list({ apiKey: key.apiKey });
}

const MODEL_CACHE_TTL_MS = 60_000;
const VALID_EFFORTS: ReadonlySet<string> = new Set(EFFORTS);
const filterEfforts = (levels: readonly string[] | undefined): readonly string[] | undefined =>
  levels ? levels.filter((level) => VALID_EFFORTS.has(level)) : undefined;
const modelCatalogCache = new Map<
  AgentClient,
  { readonly cachedAt: number; readonly result: AgentModelsResult }
>();

export function clearAgentModelCache(client?: AgentClient): void {
  if (client) modelCatalogCache.delete(client);
  else modelCatalogCache.clear();
}

function mergeModelLists(
  primary: readonly ModelChoice[],
  secondary: readonly ModelChoice[],
  defaultModel?: string,
  defaultEfforts?: readonly string[],
): ModelChoice[] {
  const merged = new Map<string, ModelChoice>();
  const add = (entry: ModelChoice) => {
    const existing = merged.get(entry.id);
    if (!existing) {
      merged.set(entry.id, { ...entry });
      return;
    }
    merged.set(entry.id, {
      id: entry.id,
      ...(existing.name || entry.name ? { name: existing.name ?? entry.name } : {}),
      ...(existing.description || entry.description
        ? { description: existing.description ?? entry.description }
        : {}),
      ...(existing.isDefault || entry.isDefault ? { isDefault: true } : {}),
      ...(existing.supportedEfforts?.length
        ? { supportedEfforts: existing.supportedEfforts }
        : entry.supportedEfforts !== undefined
          ? { supportedEfforts: entry.supportedEfforts }
          : {}),
      ...(existing.defaultEffort || entry.defaultEffort
        ? { defaultEffort: existing.defaultEffort ?? entry.defaultEffort }
        : {}),
      ...(existing.effortEmbedded || entry.effortEmbedded ? { effortEmbedded: true } : {}),
    });
  };
  for (const item of primary) add(item);
  for (const item of secondary) add(item);
  const list = [...merged.values()].map((item) => {
    const filtered = filterEfforts(item.supportedEfforts);
    const itemDefault =
      item.defaultEffort && VALID_EFFORTS.has(item.defaultEffort) ? item.defaultEffort : undefined;
    return {
      id: item.id,
      ...(item.name ? { name: item.name } : {}),
      ...(item.description ? { description: item.description } : {}),
      ...(item.isDefault || (defaultModel && item.id === defaultModel) ? { isDefault: true } : {}),
      ...(item.effortEmbedded ? { effortEmbedded: true } : {}),
      ...(filtered !== undefined
        ? { supportedEfforts: filtered }
        : !item.effortEmbedded && defaultEfforts
          ? { supportedEfforts: defaultEfforts }
          : {}),
      ...(itemDefault ? { defaultEffort: itemDefault } : {}),
    };
  });
  if (defaultModel) {
    const idx = list.findIndex((item) => item.id === defaultModel);
    if (idx > 0) {
      const [found] = list.splice(idx, 1);
      list.unshift(found!);
    }
  }
  return list;
}

/**
 * Asks the agents themselves and their native local configuration for models and supported
 * reasoning efforts. Results are cached briefly unless `refresh` is set.
 */
export const listOwnModels: AgentModelLister = async (client, signal, options = {}) => {
  const cached = modelCatalogCache.get(client);
  if (!options.refresh && cached && Date.now() - cached.cachedAt < MODEL_CACHE_TTL_MS) {
    return cached.result;
  }
  let result: AgentModelsResult;
  if (client === 'codex') {
    const [{ catalog, hasConfigFile }, live] = await Promise.all([
      readCodexLocalCatalog(),
      listAgentModels('codex', signal).then(
        (models) => ({ ok: true as const, models }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
    ]);
    if (!live.ok && !catalog.models.length) throw live.error;
    const models = mergeModelLists(
      live.ok ? live.models : [],
      catalog.models,
      catalog.defaultModel,
      catalog.defaultEfforts,
    );
    const defaultModel = catalog.defaultModel ?? models.find((m) => m.isDefault)?.id;
    const sources = [
      live.ok ? 'codex app-server' : undefined,
      hasConfigFile ? '~/.codex/config.toml' : undefined,
      catalog.catalogPath ? catalog.catalogPath.split('/').pop() : undefined,
    ].filter(Boolean);
    result = {
      models,
      ...(defaultModel ? { defaultModel } : {}),
      defaultEfforts: catalog.defaultEfforts,
      source: sources.join(' + ') || 'codex',
    };
  } else if (client === 'claude') {
    const helpRes = await run('claude', ['--help']);
    const [{ catalog, hasSettingsFile }, live] = await Promise.all([
      readClaudeLocalCatalog(helpRes.code === 0 ? helpRes.stdout : null),
      listAgentModels('claude', signal).then(
        (models) => ({ ok: true as const, models }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
    ]);
    if (!live.ok && !catalog.models.length && !catalog.hasLocalAuth) throw live.error;
    const fallbackAliases: ModelChoice[] =
      !live.ok && (hasSettingsFile || catalog.hasLocalAuth)
        ? [
            { id: 'opus', name: 'Claude Opus', supportedEfforts: catalog.defaultEfforts },
            { id: 'sonnet', name: 'Claude Sonnet', supportedEfforts: catalog.defaultEfforts },
            { id: 'haiku', name: 'Claude Haiku', supportedEfforts: catalog.defaultEfforts },
          ]
        : [];
    const models = mergeModelLists(
      live.ok ? live.models : [],
      [...catalog.models, ...fallbackAliases],
      catalog.defaultModel,
      catalog.defaultEfforts,
    );
    const defaultModel = catalog.defaultModel ?? models.find((m) => m.isDefault)?.id;
    const sources = [
      live.ok ? 'claude SDK' : undefined,
      hasSettingsFile ? '~/.claude/settings.json' : undefined,
    ].filter(Boolean);
    result = {
      models,
      ...(defaultModel ? { defaultModel } : {}),
      defaultEfforts: catalog.defaultEfforts,
      source: sources.join(' + ') || 'claude',
    };
  } else if (client === 'antigravity') {
    const [models, helpRes] = await Promise.all([
      listAgentModels('antigravity', signal),
      run('agy', ['--help']),
    ]);
    const defaultEfforts = parseCliHelpEfforts(
      helpRes.code === 0 ? helpRes.stdout : null,
      CLIENT_EFFORTS.antigravity,
    );
    result = {
      models: models.map((item) => ({
        ...item,
        ...(item.supportedEfforts === undefined && !item.effortEmbedded
          ? { supportedEfforts: defaultEfforts }
          : {}),
      })),
      defaultEfforts,
      source: 'agy models',
    };
  } else {
    const models = await listAgentModels(client, signal, { cursorModels: cursorAccountModels });
    const defaultEfforts = CLIENT_EFFORTS[client];
    const defaultModel = models.find((m) => m.isDefault)?.id;
    result = {
      models: models.map((item) => ({
        ...item,
        ...(item.supportedEfforts === undefined && !item.effortEmbedded
          ? { supportedEfforts: defaultEfforts }
          : {}),
      })),
      ...(defaultModel ? { defaultModel } : {}),
      defaultEfforts,
      source: `${client} SDK`,
    };
  }
  modelCatalogCache.set(client, { cachedAt: Date.now(), result });
  return result;
};

/** Lists the provider's models: no tokens are spent, and the key is never shown. */
async function providerReach(provider: ProviderConfig): Promise<Probe> {
  if (!provider.baseURL) return { state: 'down', detail: 'No address' };
  const key = provider.apiKey;
  const secret = typeof key === 'string' ? key : key ? process.env[key.env] : undefined;
  if (key && typeof key === 'object' && !secret)
    return { state: 'down', detail: `The environment variable ${key.env} is not set` };
  try {
    const models = await listModels(provider.baseURL, provider.protocol, secret?.trim());
    return { state: 'ok', detail: `Reachable; lists ${models.length} models` };
  } catch (error) {
    if (error instanceof HostError) return { state: 'down', detail: error.message };
    throw error;
  }
}

/** Cursor has none: its Agent SDK comes with TraceMetis. */
function installCommand(client: HealthAgent): string | undefined {
  const npm = NPM_AGENTS[client];
  if (npm) return `npm install -g ${npm.pkg}`;
  if (client === 'antigravity' && process.platform !== 'win32')
    return 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
  return undefined;
}

/**
 * Runs `argv` without a terminal until it exits. `shell` runs `argv[0]` as a shell command line.
 * Rejects with the line of its output that best says why it failed; an error named `AbortError`
 * when `signal` stopped it, or `TimeoutError` when it ran out of time.
 */
function runToEnd(
  argv: readonly string[],
  options: {
    shell?: boolean;
    minutes: number;
    signal: AbortSignal;
    onOutput?: (text: string) => void;
  },
): Promise<void> {
  const shown = options.shell ? argv[0]! : argv.join(' ');
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      shell: options.shell ?? false,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: options.signal,
    });
    let output = '';
    const take = (chunk: Buffer) => {
      const text = String(chunk);
      output = (output + text).slice(-64 * 1024);
      options.onOutput?.(text);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.minutes * 60_000);
    const named = (name: string, message: string) => Object.assign(new Error(message), { name });
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.name === 'AbortError') return reject(named('AbortError', `${shown} was stopped`));
      reject(
        new Error(
          error.code === 'ENOENT' ? `The ${argv[0]} command is not installed` : error.message,
        ),
      );
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && !timedOut) return resolve();
      if (timedOut)
        return reject(
          named('TimeoutError', `${shown} did not finish in ${options.minutes} minutes`),
        );
      const said = output
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const reason =
        said.find((line) => /EACCES|permission denied/i.test(line)) ??
        said.at(-1) ??
        `exit code ${code}`;
      reject(new Error(`${shown} failed: ${reason}`));
    });
  });
}

/** An npm agent already in npm's global folder is only made reachable, not installed again. */
async function install(client: HealthAgent, signal: AbortSignal): Promise<void> {
  const command = installCommand(client);
  if (!command) throw new Error(`TraceMetis cannot install ${client}`);
  const npm = NPM_AGENTS[client];
  if (!npm) return runToEnd([command], { shell: true, minutes: 10, signal });
  if (!(await offPath(npm.command)))
    await runToEnd([command], { shell: true, minutes: 10, signal });
  await exposeNpmCommand(npm.command);
}

function agentSdkBin(): string | undefined {
  try {
    return fileURLToPath(new URL('bin/agent-serve.js', import.meta.resolve('@grok/agent-sdk')));
  } catch {
    return undefined;
  }
}

/** Each opens a browser sign-in and waits for it; Antigravity signs in only inside `agy`. */
function loginArgv(client: HealthAgent): readonly string[] | undefined {
  if (client === 'claude') return ['claude', 'auth', 'login'];
  if (client === 'codex') return ['codex', 'login'];
  if (client === 'cursor') {
    const bin = agentSdkBin();
    return bin ? [process.execPath, bin, 'login'] : undefined;
  }
  return undefined;
}

function loginCommand(client: HealthAgent): string | undefined {
  if (client === 'cursor') return agentSdkBin() ? 'npx agent-sdk login' : undefined;
  return loginArgv(client)?.join(' ');
}

const SIGN_IN_URL = /https:\/\/[^\s"'<>]+/;

function logIn(
  client: HealthAgent,
  onSignInUrl: (url: string) => void,
  signal: AbortSignal,
): Promise<void> {
  const argv = loginArgv(client);
  if (!argv) return Promise.reject(new Error(`TraceMetis cannot log in to ${client}`));
  let seen = false;
  return runToEnd(argv, {
    minutes: 3,
    signal,
    onOutput: (text) => {
      const url = !seen && SIGN_IN_URL.exec(text)?.[0];
      if (!url) return;
      seen = true;
      onSignInUrl(url);
    },
  });
}

export const defaultHealthProbes: HealthProbes = {
  agent: agentLogin,
  provider: providerReach,
  installCommand,
  install,
  loginCommand,
  logIn,
};

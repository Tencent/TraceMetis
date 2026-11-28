import { access } from 'node:fs/promises';
import type { AgentClient, ModelChoice } from '@tracemetis/model-anyagent';
import {
  HostError,
  type AgentModelsRequest,
  type AgentModelsResult,
  type ApiKeyView,
  type ConfigInput,
  type ConfigIssue,
  type ConfigView,
  type DiscoverModelsRequest,
  type DiscoverModelsResult,
  type ServiceSettingInput,
} from '@tracemetis/web';
import { STAGE_LABELS, resolveAgents } from './agents.js';
import {
  BUDGETS,
  CONFIG_NAME,
  DEFAULT_BUDGETS,
  DEFAULT_CONCURRENCY,
  DEFAULT_SCAN,
  MAX_CONCURRENCY,
  MAX_SCAN_DAYS,
  STAGES,
  emptyConfig,
  readConfig,
  setConfigValue,
  writeConfig,
  type ApiKeySetting,
  type Protocol,
  type UserConfig,
} from './config.js';

const options: ConfigView['options'] = {
  budgets: DEFAULT_BUDGETS,
  concurrency: { defaults: DEFAULT_CONCURRENCY, max: MAX_CONCURRENCY },
  scan: { ...DEFAULT_SCAN, maxDays: MAX_SCAN_DAYS },
  agents: [
    {
      id: 'claude',
      label: 'Claude',
      description:
        'Claude Code. Uses your Claude login, or a provider with the Anthropic Messages API.',
    },
    {
      id: 'codex',
      label: 'Codex',
      description: 'OpenAI Codex. Uses your Codex login, or a provider with the Responses API.',
    },
    { id: 'pi', label: 'Pi', description: 'The Pi coding agent with its own settings.' },
    { id: 'cursor', label: 'Cursor', description: 'The Cursor agent with its own settings.' },
    {
      id: 'codebuddy',
      label: 'CodeBuddy',
      description:
        'CodeBuddy Code. Uses your CodeBuddy login, or a provider with the Chat Completions API.',
    },
    {
      id: 'antigravity',
      label: 'Antigravity',
      description:
        'The Antigravity CLI (agy). Uses your Google sign-in; its model names carry their effort.',
    },
  ],
  protocols: [
    {
      id: 'anthropic-compatible',
      label: 'Anthropic Messages',
      description: 'Endpoints that implement the Anthropic Messages API; works with Claude.',
    },
    {
      id: 'openai-compatible',
      label: 'OpenAI compatible',
      description:
        'Endpoints that implement the OpenAI APIs: Codex uses Responses, CodeBuddy Chat Completions.',
    },
    {
      id: 'litellm',
      label: 'LiteLLM gateway',
      description: 'A LiteLLM proxy, which can serve several protocols.',
    },
  ],
  efforts: [
    { id: 'low', label: 'Low', description: 'Fastest; little deliberation.' },
    { id: 'medium', label: 'Medium', description: 'Balanced.' },
    { id: 'high', label: 'High', description: 'Most deliberate and slowest.' },
  ],
  stages: [
    {
      id: 'label',
      label: STAGE_LABELS.label,
      description: 'Reads each batch of actions and groups them into goal blocks.',
    },
    {
      id: 'organize',
      label: STAGE_LABELS.organize,
      description: 'Consolidates quiet subtrees whose structure has problems.',
    },
    {
      id: 'name',
      label: STAGE_LABELS.name,
      description: 'Writes the short names and conclusions of the blocks.',
    },
    {
      id: 'present',
      label: STAGE_LABELS.present,
      description: 'Writes the reader questions and fact cards of each block.',
    },
  ],
};

async function exists(path: string) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** The last four characters show which key is stored without revealing it. */
const hint = (key: string) => (key.length > 12 ? `…${key.slice(-4)}` : 'hidden');

function issues(config: UserConfig): ConfigIssue[] {
  const result: ConfigIssue[] = [];
  const providers = new Set<string>();
  const reference = (field: string, name: string | undefined) => {
    if (!name) return;
    if (!Object.hasOwn(config.providers, name))
      result.push({ field, message: `Provider “${name}” is selected but not defined.` });
    else providers.add(name);
  };
  reference('agent.provider', config.agent.provider);
  for (const stage of STAGES) reference(`stages.${stage}.provider`, config.stages[stage]?.provider);
  for (const [name, provider] of Object.entries(config.providers)) {
    const missing = [!provider.baseURL && 'address', !provider.apiKey && 'API key'].filter(Boolean);
    if (missing.length && providers.has(name))
      result.push({
        field: `providers.${name}`,
        message: `“${name}” needs ${missing.join(' and ')} before an analysis can use it.`,
      });
    const key = provider.apiKey;
    if (key && typeof key === 'object' && !process.env[key.env])
      result.push({
        field: `providers.${name}.apiKey`,
        message: `The environment variable ${key.env} is not set for the TraceMetis process.`,
      });
  }
  if (!result.length)
    try {
      resolveAgents(config);
    } catch (error) {
      result.push({ field: 'agents', message: (error as Error).message });
    }
  return result;
}

/** How an API key or token is set, without revealing a stored one. */
const keyView = (key: ApiKeySetting | undefined): ApiKeyView =>
  key === undefined
    ? { kind: 'none' }
    : typeof key === 'string'
      ? { kind: 'stored', hint: hint(key) }
      : { kind: 'env', name: key.env, present: !!process.env[key.env] };

export async function configView(path: string): Promise<ConfigView> {
  const config = await readConfig(path);
  const service = config.service ?? {};
  return {
    path,
    exists: await exists(path),
    ...(config.prefill ? { prefill: config.prefill } : {}),
    ...(config.language ? { language: config.language } : {}),
    ...(config.details ? { details: config.details } : {}),
    agent: { ...config.agent },
    stages: Object.fromEntries(
      STAGES.flatMap((s) => (config.stages[s] ? [[s, { ...config.stages[s] }]] : [])),
    ),
    providers: Object.entries(config.providers).map(([name, p]) => ({
      name,
      ...(p.protocol ? { protocol: p.protocol } : {}),
      ...(p.baseURL ? { baseURL: p.baseURL } : {}),
      apiKey: keyView(p.apiKey),
    })),
    budgets: Object.fromEntries(
      BUDGETS.flatMap((b) => (config.budgets[b] ? [[b, { ...config.budgets[b] }]] : [])),
    ),
    concurrency: { ...config.concurrency },
    scan: {
      ...config.scan,
      ...(config.scan.sources ? { sources: { ...config.scan.sources } } : {}),
    },
    service: {
      ...(service.url ? { url: service.url } : {}),
      token: keyView(service.token),
      ...(service.profile ? { profile: service.profile } : {}),
      ...(service.default !== undefined ? { default: service.default } : {}),
    },
    issues: issues(config),
    options,
  };
}

/**
 * Replaces the analysis service settings from their form, keeping a stored token it was asked
 * to keep; the rest of the file stays.
 */
export async function saveServiceView(path: string, input: ServiceSettingInput): Promise<void> {
  if (!input || typeof input !== 'object') throw new HostError('Expected service settings');
  await writeConfig(path, (config) => {
    const old = config.service;
    delete config.service;
    if (typeof input.url === 'string' && input.url.trim()) apply(config, 'service.url', input.url);
    switch (input.token?.kind) {
      case 'value':
        apply(config, 'service.token', input.token.value);
        break;
      case 'env':
        apply(config, 'service.tokenEnv', input.token.name);
        break;
      case 'keep':
        if (old?.token !== undefined)
          (config.service ??= {}).token =
            typeof old.token === 'string' ? old.token : { env: old.token.env };
        break;
      case 'none':
      case undefined:
        break;
      default:
        throw new HostError('service.token: unknown token setting');
    }
    if (input.profile) apply(config, 'service.profile', input.profile);
    if (input.default !== undefined) apply(config, 'service.default', input.default);
    if (config.service && !Object.keys(config.service).length) delete config.service;
    return true;
  });
}

const apply = (config: UserConfig, key: string, value: unknown) => {
  try {
    setConfigValue(config, key, value);
  } catch (error) {
    throw new HostError(`${key}: ${(error as Error).message}`);
  }
};

const unique = (kind: string, names: Set<string>, name: unknown): string => {
  if (typeof name !== 'string' || !CONFIG_NAME.test(name))
    throw new HostError(
      `${kind} names start with a letter and use letters, digits, - or _: ${String(name)}`,
    );
  if (names.has(name)) throw new HostError(`${kind} names must be unique: ${name}`);
  names.add(name);
  return name;
};

/**
 * Replaces the whole file from the editor's form, keeping stored keys it was asked to keep, the
 * theme, which the page header sets, and the scan's sources, which have a dialog of their own.
 */
export async function saveConfigView(path: string, input: ConfigInput): Promise<ConfigView> {
  if (!input || typeof input !== 'object' || !Array.isArray(input.providers))
    throw new HostError('Expected a configuration with a providers list');
  await writeConfig(path, (old) => {
    const config = emptyConfig();
    if (input.budgets === undefined) config.budgets = old.budgets;
    else if (!input.budgets || typeof input.budgets !== 'object')
      throw new HostError('budgets: expected an object of limits');
    else
      for (const [name, fields] of Object.entries(input.budgets))
        for (const [field, value] of Object.entries(fields ?? {}))
          apply(config, `budget.${name}.${field}`, value);
    if (input.concurrency === undefined) config.concurrency = old.concurrency;
    else if (!input.concurrency || typeof input.concurrency !== 'object')
      throw new HostError('concurrency: expected an object of numbers');
    else
      for (const [name, value] of Object.entries(input.concurrency))
        apply(config, 'concurrency.' + name, value);
    if (input.scan === undefined) config.scan = old.scan;
    else if (!input.scan || typeof input.scan !== 'object')
      throw new HostError('scan: expected an object of scan settings');
    else {
      for (const [name, value] of Object.entries(input.scan))
        if (value !== undefined && name !== 'sources') apply(config, 'scan.' + name, value);
      if (old.scan.sources) config.scan.sources = old.scan.sources;
    }
    if (input.prefill) apply(config, 'prefill', input.prefill);
    if (input.language) apply(config, 'language', input.language);
    if (input.details) apply(config, 'details', input.details);
    if (old.theme) config.theme = old.theme;
    if (old.service) config.service = old.service;
    const providers = new Set<string>();
    for (const provider of input.providers) {
      const name = unique('Provider', providers, provider?.name);
      const prefix = `provider.${name}.`;
      if (provider.protocol) apply(config, prefix + 'protocol', provider.protocol);
      if (provider.baseURL) apply(config, prefix + 'baseURL', provider.baseURL);
      const key = provider.apiKey;
      switch (key?.kind) {
        case 'env':
          apply(config, prefix + 'apiKeyEnv', key.name);
          break;
        case 'value':
          apply(config, prefix + 'apiKey', key.value);
          break;
        case 'keep': {
          const previous = old.providers[provider.previousName ?? name]?.apiKey;
          if (previous !== undefined)
            (config.providers[name] ??= {}).apiKey =
              typeof previous === 'string' ? previous : { env: previous.env };
          break;
        }
        case 'none':
          break;
        default:
          throw new HostError(`${prefix}apiKey: unknown key setting`);
      }
      config.providers[name] ??= {};
    }
    const agent = (prefix: string, setting: ConfigInput['agent'] | undefined) => {
      if (setting?.provider && !providers.has(setting.provider))
        throw new HostError(`${prefix}provider: “${setting.provider}” is not one of the providers`);
      for (const field of ['client', 'provider', 'model', 'effort'] as const)
        if (setting?.[field]) apply(config, prefix + field, setting[field]);
    };
    agent('agent.', input.agent);
    for (const stage of STAGES) agent(`stage.${stage}.`, input.stages?.[stage]);
    return config;
  });
  return configView(path);
}

const DISCOVERY_TIMEOUT_MS = 15_000;

function modelNames(body: unknown): string[] | undefined {
  const list = Array.isArray(body)
    ? body
    : body && typeof body === 'object'
      ? ((body as { data?: unknown }).data ?? (body as { models?: unknown }).models)
      : undefined;
  if (!Array.isArray(list)) return undefined;
  const names = list.flatMap((item: unknown) => {
    if (typeof item === 'string') return [item];
    if (item && typeof item === 'object') {
      const { id, name } = item as { id?: unknown; name?: unknown };
      if (typeof id === 'string') return [id];
      if (typeof name === 'string') return [name];
    }
    return [];
  });
  return [...new Set(names)].sort((a, b) => a.localeCompare(b));
}

/**
 * Lists the models of a provider form. Anthropic endpoints are asked for `/v1/models` with
 * `x-api-key`; OpenAI-compatible ones and LiteLLM for `/models` with a bearer token, with and
 * without `/v1`. Error messages name the address, never the key.
 */
export async function discoverModels(
  path: string,
  request: DiscoverModelsRequest,
  fetcher: typeof fetch = fetch,
): Promise<DiscoverModelsResult> {
  const provider = request?.provider;
  if (!provider || typeof provider !== 'object') throw new HostError('Expected a provider');
  const scratch = emptyConfig();
  const prefix = 'provider.discover.';
  if (!provider.baseURL) throw new HostError('Enter the provider address first');
  apply(scratch, prefix + 'baseURL', provider.baseURL);
  if (provider.protocol) apply(scratch, prefix + 'protocol', provider.protocol);
  let key: ApiKeySetting | undefined;
  switch (provider.apiKey?.kind) {
    case 'value':
      key = provider.apiKey.value;
      break;
    case 'env':
      key = { env: provider.apiKey.name };
      break;
    case 'keep':
      key = (await readConfig(path)).providers[provider.previousName ?? provider.name]?.apiKey;
      break;
  }
  const secret = typeof key === 'string' ? key : key ? process.env[key.env] : undefined;
  if (key && typeof key === 'object' && !secret)
    throw new HostError(`The environment variable ${key.env} is not set`);
  const { baseURL, protocol } = scratch.providers.discover!;
  try {
    return { models: await listModels(baseURL!, protocol, secret?.trim(), fetcher) };
  } catch (error) {
    if (error instanceof HostError)
      throw new HostError(error.message + '. Type the model name instead.');
    throw error;
  }
}

const AGENT_LISTING_TIMEOUT_MS = 30_000;

export type AgentModelLister = (client: AgentClient, signal: AbortSignal) => Promise<ModelChoice[]>;

/** Lists the models an agent's own login offers; a HostError says what went wrong. */
export async function discoverAgentModels(
  request: AgentModelsRequest,
  list: AgentModelLister,
): Promise<AgentModelsResult> {
  const agent = options.agents.find((a) => a.id === request?.client);
  if (!agent) throw new HostError('Unknown agent ' + String(request?.client));
  let models: ModelChoice[];
  try {
    models = await list(agent.id as AgentClient, AbortSignal.timeout(AGENT_LISTING_TIMEOUT_MS));
  } catch (error) {
    throw new HostError(listingFailure(agent, error) + '. Type the model name instead.');
  }
  if (!models.length)
    throw new HostError(
      `${agent.label} listed no models for your login. Type the model name instead.`,
    );
  return { models };
}

function listingFailure(agent: { id: string; label: string }, error: unknown): string {
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  const message = error instanceof Error ? error.message : String(error);
  if (name === 'TimeoutError')
    return `${agent.label} did not answer within ${AGENT_LISTING_TIMEOUT_MS / 1000} seconds`;
  if (code === 'ENOENT') return `The ${agent.id} command is not installed`;
  if (code === 'SDK_UNAVAILABLE') return `The ${agent.label} SDK is not installed`;
  if (code === 'AUTHENTICATION_REQUIRED') return message.replace(/\.$/, '');
  const line = message.split('\n')[0]!.trim().replace(/\.$/, '').slice(0, 200);
  return `${agent.label} could not list its models${line ? ': ' + line : ''}`;
}

/** Model names a provider lists; a HostError names the address and what went wrong. */
export async function listModels(
  baseURL: string,
  protocol: Protocol | undefined,
  secret: string | undefined,
  fetcher: typeof fetch = fetch,
): Promise<string[]> {
  const base = baseURL.replace(/\/+$/, '');
  const anthropic = protocol === 'anthropic-compatible';
  const versioned = /\/v\d+$/.test(base);
  const urls = anthropic
    ? [`${versioned ? base : base + '/v1'}/models?limit=1000`]
    : versioned
      ? [`${base}/models`]
      : [`${base}/v1/models`, `${base}/models`];
  const headers: Record<string, string> = { accept: 'application/json' };
  if (anthropic) {
    headers['anthropic-version'] = '2023-06-01';
    if (secret) headers['x-api-key'] = secret;
  } else if (secret) headers.authorization = `Bearer ${secret}`;
  let failure = 'The provider does not list its models';
  for (const url of urls) {
    const shown = url.replace(/\?.*$/, '');
    let response: Response;
    try {
      response = await fetcher(url, {
        headers,
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
    } catch (error) {
      failure =
        (error as Error).name === 'TimeoutError'
          ? `${shown} did not answer within ${DISCOVERY_TIMEOUT_MS / 1000} seconds`
          : `Could not reach ${shown}`;
      continue;
    }
    if (!response.ok) {
      failure =
        response.status === 401 || response.status === 403
          ? `${shown} rejected the API key (HTTP ${response.status})`
          : `${shown} answered HTTP ${response.status}`;
      continue;
    }
    const names = modelNames(await response.json().catch(() => undefined));
    if (names?.length) return names;
    failure = `${shown} returned no model list`;
  }
  throw new HostError(failure);
}

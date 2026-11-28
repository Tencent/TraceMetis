import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { AGENT_FORMATS, type AgentFormat } from '@tracemetis/web';
import type { CliOutput } from './index.js';

export const AGENT_CLIENTS = [
  'claude',
  'codex',
  'pi',
  'cursor',
  'codebuddy',
  'antigravity',
] as const;
/**
 * Model-driven stages of tree building. Turning the log into actions is mechanical and has no
 * agent: `label` groups actions into goal blocks, `organize` consolidates blocks, `name`
 * renames them and `present` writes the detail cards.
 */
export const STAGES = ['label', 'organize', 'name', 'present'] as const;
export const PROTOCOLS = ['anthropic-compatible', 'openai-compatible', 'litellm'] as const;
export const EFFORTS = ['low', 'medium', 'high'] as const;
export type AgentClientName = (typeof AGENT_CLIENTS)[number];
export type Stage = (typeof STAGES)[number];
export type Protocol = (typeof PROTOCOLS)[number];
export type EffortLevel = (typeof EFFORTS)[number];

export type ApiKeySetting = string | { env: string };
/** An endpoint and how to authenticate to it. */
export type ProviderConfig = { protocol?: Protocol; baseURL?: string; apiKey?: ApiKeySetting };
/**
 * What a stage runs on. `provider` and `model` go together: without a provider, the agent's
 * own login serves the model. `effort` replaces the effort the pipeline asks for.
 */
export type AgentSetting = {
  client?: AgentClientName;
  provider?: string;
  model?: string;
  effort?: EffortLevel;
};
/**
 * Spending limits of one invocation: `goals` applies to each caller of a batch (its user-turn
 * and labeler calls, or its naming), `presentation` to one presentation run. A resumed run
 * starts a fresh budget, so raising a limit and resuming finishes a run that ran out.
 */
export const BUDGETS = ['goals', 'presentation'] as const;
export type BudgetName = (typeof BUDGETS)[number];
const budgetFields = [
  'maxModelCalls',
  'maxInputTokens',
  'maxOutputTokens',
  'maxRepairRounds',
] as const;
type BudgetField = (typeof budgetFields)[number];
export type BudgetSetting = Partial<Record<BudgetField, number>>;
/** Goal analysis takes its repair rounds from `--rounds`. */
export const DEFAULT_BUDGETS = {
  goals: { maxModelCalls: 40, maxInputTokens: 4_000_000, maxOutputTokens: 400_000 },
  presentation: {
    maxModelCalls: 400,
    maxInputTokens: 6_000_000,
    maxOutputTokens: 500_000,
    maxRepairRounds: 1,
  },
} as const satisfies Record<BudgetName, BudgetSetting>;

/**
 * How much is done at once: `scan` is the number of session logs a scan converts together,
 * `analyses` the number of complete analyses the web service runs together (followed live
 * sessions always run), and `details` the number of detail cards one analysis writes together.
 */
export const CONCURRENCY = ['scan', 'analyses', 'details'] as const;
export type ConcurrencyName = (typeof CONCURRENCY)[number];
export type ConcurrencySetting = Partial<Record<ConcurrencyName, number>>;
export const DEFAULT_CONCURRENCY = { scan: 8, analyses: 2, details: 2 } as const satisfies Record<
  ConcurrencyName,
  number
>;
export const MAX_CONCURRENCY = { scan: 32, analyses: 8, details: 8 } as const satisfies Record<
  ConcurrencyName,
  number
>;

/** The configured numbers over the defaults. */
export const concurrencyOf = (config: UserConfig): Record<ConcurrencyName, number> => ({
  ...DEFAULT_CONCURRENCY,
  ...config.concurrency,
});

/**
 * Which sessions a scan converts: logs written in the last `days` days by one of `agents` (every
 * agent when unset). A converted session with no more actions than `moreActionsThan` is not
 * listed, unless it was added by path or analyzed. `sources` names the folders a scan reads for
 * an agent instead of the agent's own, as typed: absolute, or starting with `~`.
 */
export const SCAN_FIELDS = ['days', 'moreActionsThan', 'agents'] as const;
export type ScanField = (typeof SCAN_FIELDS)[number];
export const SCAN_AGENTS = AGENT_FORMATS;
export type ScanAgent = AgentFormat;
export type ScanSetting = {
  days?: number;
  moreActionsThan?: number;
  agents?: ScanAgent[];
  sources?: Partial<Record<ScanAgent, string[]>>;
};
export const DEFAULT_SCAN = { days: 30, moreActionsThan: 1 } as const;
export const MAX_SCAN_DAYS = 3650;

/** The configured range over the defaults; `agents` lists every agent when unset. */
export const scanOf = (
  config: UserConfig,
): {
  days: number;
  moreActionsThan: number;
  agents: readonly ScanAgent[];
  sources?: Partial<Record<ScanAgent, readonly string[]>>;
} => ({
  ...DEFAULT_SCAN,
  agents: SCAN_AGENTS,
  ...config.scan,
});

export const PREFILLS = ['last', 'settings'] as const;
export type Prefill = (typeof PREFILLS)[number];
/** Languages of the reader text an analysis writes; `en` when unset. */
export const LANGUAGES = ['en', 'zh'] as const;
export type Language = (typeof LANGUAGES)[number];
/** Whether new analyses write every block's detail card (`all`) or only those asked for (`none`, the default). */
export const DETAILS = ['all', 'none'] as const;
export type DetailsSetting = (typeof DETAILS)[number];
/** The colors of the web pages: `auto`, the default, follows the system. */
export const THEMES = ['auto', 'light', 'dark'] as const;
export type Theme = (typeof THEMES)[number];

/**
 * An analysis service ("tracemetis serve") that runs analyses instead of this computer: its API
 * address, access token, the profile new analyses propose and whether they use it by default.
 */
export type ServiceSetting = {
  url?: string;
  token?: ApiKeySetting;
  profile?: string;
  default?: boolean;
};
const serviceFields = ['url', 'token', 'tokenEnv', 'profile', 'default'] as const;
type ServiceField = (typeof serviceFields)[number];

/** Where the API lives when an address names only the service's origin. */
const SERVICE_API_PATH = '/api/v1/tracemetis';

/**
 * The API address of an analysis service as typed: an HTTP(S) address without credentials,
 * query or fragment. A bare origin gets the API's path; a trailing slash goes.
 */
export function normalizeServiceUrl(value: string): string {
  const url = URL.parse(value.trim());
  if (
    !url ||
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error(
      'service.url must be an HTTP(S) address without credentials, query or fragment',
    );
  const path = url.pathname.replace(/\/+$/, '');
  return url.origin + (path || SERVICE_API_PATH);
}

export type UserConfig = {
  /** What the web service's start dialog proposes: the last start's choices (default) or these settings. */
  prefill?: Prefill;
  /** Language of names, conclusions and detail cards in new analyses. */
  language?: Language;
  /** `all` writes every block's card once the tree is finished; otherwise a card is written when asked for. */
  details?: DetailsSetting;
  theme?: Theme;
  agent: AgentSetting;
  stages: Partial<Record<Stage, AgentSetting>>;
  providers: Record<string, ProviderConfig>;
  budgets: Partial<Record<BudgetName, BudgetSetting>>;
  concurrency: ConcurrencySetting;
  scan: ScanSetting;
  service?: ServiceSetting;
};

export const emptyConfig = (): UserConfig => ({
  agent: {},
  stages: Object.create(null) as UserConfig['stages'],
  providers: Object.create(null) as UserConfig['providers'],
  budgets: Object.create(null) as UserConfig['budgets'],
  concurrency: {},
  scan: {},
});

/** The configured limits over the defaults. */
export function budgetOf<B extends BudgetName>(
  config: UserConfig,
  name: B,
): { [K in keyof (typeof DEFAULT_BUDGETS)[B]]: number } {
  return { ...DEFAULT_BUDGETS[name], ...config.budgets[name] } as {
    [K in keyof (typeof DEFAULT_BUDGETS)[B]]: number;
  };
}

export const CONFIG_NAME = /^[a-zA-Z][\w-]{0,63}$/;
const providerFields = ['protocol', 'baseURL', 'apiKey', 'apiKeyEnv'] as const;
const agentFields = ['client', 'provider', 'model', 'effort'] as const;
/** Removed settings: the semantic reviewer, and the engine that only analyze-goals honored. */
const retiredKeys = ['reviewer', 'review_service', 'review_model', 'engine'];
const usage = `Usage: tracemetis config <key> [<value>]
       tracemetis config get <key> | set [--stdin] <key> [<value>] | unset <key> | list
Keys: prefill                               ${PREFILLS.join('|')}: what the web start dialog proposes
      language                              ${LANGUAGES.join('|')}: language of new analyses (default en)
      details                               ${DETAILS.join('|')}: whether new analyses write every block's detail card (default none: only those asked for)
      theme                                 ${THEMES.join('|')}: colors of the web pages (default auto, which follows the system)
      agent.{${agentFields.join(',')}}    default agent, provider, model and effort
      stage.<${STAGES.join('|')}>.{${agentFields.join(',')}}
      provider.<name>.{${providerFields.join(',')}}
      budget.goals.{${budgetFields.slice(0, 3).join(',')}}
      budget.presentation.{${budgetFields.join(',')}}
      concurrency.scan                      session logs a scan converts at once (default ${DEFAULT_CONCURRENCY.scan}, up to ${MAX_CONCURRENCY.scan})
      concurrency.analyses                  complete analyses the web service runs at once (default ${DEFAULT_CONCURRENCY.analyses}, up to ${MAX_CONCURRENCY.analyses})
      concurrency.details                   detail cards one analysis writes at once (default ${DEFAULT_CONCURRENCY.details}, up to ${MAX_CONCURRENCY.details})
      scan.days                             a scan converts logs written in the last this many days (default ${DEFAULT_SCAN.days})
      scan.moreActionsThan                  sessions with no more actions are not listed (default ${DEFAULT_SCAN.moreActionsThan})
      scan.agents                           agents a scan reads, comma-separated: ${SCAN_AGENTS.join(',')} (default all)
      scan.sources.<agent>                  folders a scan reads for the agent instead of its own, separated by "${delimiter}"
      service.url                           address of an analysis service ("tracemetis serve"), such as
                                            http://127.0.0.1:8766/api/v1/tracemetis
      service.{token,tokenEnv}              its access token, or the environment variable holding it; unset uses
                                            the token of a service of this computer at that address
      service.profile                       the service's analysis profile new analyses propose (default: the service's)
      service.default                       true|false: new analyses run on the service unless told otherwise
File: ~/.tracemetis/config.json
List masks API keys and the service token. An explicit get prints the selected value.
"tracemetis service profiles" lists the profiles of the service; "tracemetis service --help" edits them.
`;

type Path =
  | { readonly kind: 'prefill' }
  | { readonly kind: 'language' }
  | { readonly kind: 'details' }
  | { readonly kind: 'theme' }
  | { readonly kind: 'agent'; readonly field: (typeof agentFields)[number] }
  | { readonly kind: 'stage'; readonly stage: Stage; readonly field: (typeof agentFields)[number] }
  | {
      readonly kind: 'provider';
      readonly name: string;
      readonly field: (typeof providerFields)[number];
    }
  | { readonly kind: 'budget'; readonly name: BudgetName; readonly field: BudgetField }
  | { readonly kind: 'concurrency'; readonly name: ConcurrencyName }
  | { readonly kind: 'scan'; readonly name: ScanField }
  | { readonly kind: 'source'; readonly agent: ScanAgent }
  | { readonly kind: 'service'; readonly field: ServiceField };

const pick = <T extends string>(list: readonly T[], value: string | undefined) =>
  list.find((f) => f.toLowerCase() === value?.toLowerCase());

function keyPath(key: string): Path {
  const parts = key.split('.');
  const section = parts[0]!.toLowerCase();
  if (parts.length === 1 && section === 'prefill') return { kind: 'prefill' };
  if (parts.length === 1 && section === 'language') return { kind: 'language' };
  if (parts.length === 1 && section === 'details') return { kind: 'details' };
  if (parts.length === 1 && section === 'theme') return { kind: 'theme' };
  if (parts.length === 2 && section === 'agent') {
    const field = pick(agentFields, parts[1]);
    if (field) return { kind: 'agent', field };
  }
  if (parts.length === 2 && section === 'concurrency') {
    const name = pick(CONCURRENCY, parts[1]);
    if (name) return { kind: 'concurrency', name };
  }
  if (parts.length === 2 && section === 'scan') {
    const name = pick(SCAN_FIELDS, parts[1]);
    if (name) return { kind: 'scan', name };
  }
  if (parts.length === 2 && section === 'service') {
    const field = pick(serviceFields, parts[1]);
    if (field) return { kind: 'service', field };
  }
  if (parts.length === 3) {
    const [, name, last] = parts as [string, string, string];
    if (section === 'scan' && name.toLowerCase() === 'sources') {
      const agent = pick(SCAN_AGENTS, last);
      if (agent) return { kind: 'source', agent };
    }
    if (section === 'stage' || section === 'stages') {
      const stage = pick(STAGES, name);
      const field = pick(agentFields, last);
      if (stage && field) return { kind: 'stage', stage, field };
    }
    if ((section === 'provider' || section === 'providers') && CONFIG_NAME.test(name)) {
      const field = pick(providerFields, last);
      if (field) return { kind: 'provider', name, field };
    }
    if (section === 'budget' || section === 'budgets') {
      const budget = pick(BUDGETS, name);
      const field = pick(budgetFields, last);
      if (budget === 'goals' && field === 'maxRepairRounds')
        throw new Error('Goal analysis sets its repair rounds with --rounds');
      if (budget && field) return { kind: 'budget', name: budget, field };
    }
  }
  throw new Error('Unknown configuration key. See tracemetis config --help.');
}

const label = (path: Path) =>
  path.kind === 'prefill' ||
  path.kind === 'language' ||
  path.kind === 'details' ||
  path.kind === 'theme'
    ? path.kind
    : path.kind === 'agent'
      ? `agent.${path.field}`
      : path.kind === 'stage'
        ? `stage.${path.stage}.${path.field}`
        : path.kind === 'source'
          ? `scan.sources.${path.agent}`
          : path.kind === 'service'
            ? `service.${path.field}`
            : path.kind === 'concurrency' || path.kind === 'scan'
              ? `${path.kind}.${path.name}`
              : `${path.kind}.${path.name}.${path.field}`;

function check(path: Path, value: unknown): asserts value is string {
  const key = label(path);
  if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/u.test(value))
    throw new Error(`Expected a non-empty single-line value for ${key}`);
  const field =
    path.kind === 'prefill' ||
    path.kind === 'language' ||
    path.kind === 'details' ||
    path.kind === 'theme' ||
    path.kind === 'budget' ||
    path.kind === 'concurrency' ||
    path.kind === 'scan' ||
    path.kind === 'source'
      ? path.kind
      : path.field;
  switch (field) {
    case 'prefill':
      if (!PREFILLS.some((p) => p === value))
        throw new Error('prefill must be ' + PREFILLS.join(' or '));
      break;
    case 'language':
      if (!LANGUAGES.some((l) => l === value))
        throw new Error('language must be ' + LANGUAGES.join(' or '));
      break;
    case 'details':
      if (!DETAILS.some((d) => d === value))
        throw new Error('details must be ' + DETAILS.join(' or '));
      break;
    case 'theme':
      if (!THEMES.some((t) => t === value)) throw new Error('theme must be ' + THEMES.join(', '));
      break;
    case 'client':
      if (!AGENT_CLIENTS.some((c) => c === value))
        throw new Error(`${key} must be ${AGENT_CLIENTS.join(', ')}`);
      break;
    case 'provider':
      if (!CONFIG_NAME.test(value)) throw new Error('Invalid provider name');
      break;
    case 'effort':
      if (!EFFORTS.some((e) => e === value)) throw new Error('effort must be low, medium or high');
      break;
    case 'apiKeyEnv':
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value))
        throw new Error('Invalid environment variable name');
      break;
    case 'baseURL': {
      const url = URL.parse(value);
      if (
        !url ||
        !['https:', 'http:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw new Error(
          'baseURL must be an HTTP(S) endpoint without credentials, query or fragment',
        );
      break;
    }
    case 'protocol':
      if (!PROTOCOLS.some((t) => t === value))
        throw new Error('protocol must be ' + PROTOCOLS.join(', '));
  }
}

const whole = (value: unknown) =>
  typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;

/** A whole number, from JSON or from the command line. */
function limit(path: Path & { kind: 'budget' }, value: unknown): number {
  const n = whole(value);
  const least = path.field === 'maxRepairRounds' ? 0 : 1;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < least)
    throw new Error(`${label(path)} must be a whole number of at least ${least}`);
  return n;
}

function workers(path: Path & { kind: 'concurrency' }, value: unknown): number {
  const n = whole(value);
  const most = MAX_CONCURRENCY[path.name];
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > most)
    throw new Error(`${label(path)} must be a whole number from 1 to ${most}`);
  return n;
}

/** A scan field, from JSON or from the command line, where agents are separated by commas. */
function scanValue(path: Path & { kind: 'scan' }, value: unknown): number | ScanAgent[] {
  if (path.name === 'agents') {
    const list =
      typeof value === 'string' ? value.split(',').map((a) => a.trim()) : (value as unknown[]);
    if (!Array.isArray(list) || !list.length || list.some((a) => !SCAN_AGENTS.some((s) => s === a)))
      throw new Error(`scan.agents must list one or more of ${SCAN_AGENTS.join(', ')}`);
    return SCAN_AGENTS.filter((a) => list.includes(a));
  }
  const n = whole(value);
  const [least, most] = path.name === 'days' ? [1, MAX_SCAN_DAYS] : [0, Number.MAX_SAFE_INTEGER];
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < least || n > most)
    throw new Error(
      path.name === 'days'
        ? `scan.days must be a whole number from 1 to ${MAX_SCAN_DAYS}`
        : `scan.moreActionsThan must be a whole number of at least 0`,
    );
  return n;
}

/**
 * The folders of a source, from JSON or from the command line, where they are separated as in
 * PATH. Each is absolute or starts with `~`, and none is listed twice.
 */
function sourceFolders(path: Path & { kind: 'source' }, value: unknown): string[] {
  const key = label(path);
  const list =
    typeof value === 'string' ? value.split(delimiter).map((f) => f.trim()) : (value as unknown[]);
  if (!Array.isArray(list) || !list.length) throw new Error(`${key} must list one or more folders`);
  const folders: string[] = [];
  for (const folder of list) {
    if (typeof folder !== 'string' || !folder.trim() || /[\r\n\0]/u.test(folder))
      throw new Error(`${key} must list folders, one line each`);
    const typed = folder.trim();
    if (!(typed === '~' || typed.startsWith('~/') || isAbsolute(typed)))
      throw new Error(`${key}: ${typed} is not an absolute path or a path from ~`);
    if (folders.includes(typed)) throw new Error(`${key} lists ${typed} twice`);
    folders.push(typed);
  }
  return folders;
}

function setService(config: UserConfig, path: Path & { kind: 'service' }, value: unknown) {
  const service = (config.service ??= {});
  if (path.field === 'default') {
    const on = value === 'true' ? true : value === 'false' ? false : value;
    if (typeof on !== 'boolean') throw new Error('service.default must be true or false');
    service.default = on;
    return;
  }
  check(path, value);
  const text = value.trim();
  switch (path.field) {
    case 'url':
      service.url = normalizeServiceUrl(text);
      return;
    case 'token':
      service.token = text;
      return;
    case 'tokenEnv':
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(text))
        throw new Error('Invalid environment variable name');
      service.token = { env: text };
      return;
    case 'profile':
      if (!CONFIG_NAME.test(text)) throw new Error('Invalid profile name');
      service.profile = text;
  }
}

function setPath(config: UserConfig, path: Path, value: unknown) {
  if (path.kind === 'service') {
    setService(config, path, value);
    return;
  }
  if (path.kind === 'source') {
    (config.scan.sources ??= {})[path.agent] = sourceFolders(path, value);
    return;
  }
  if (path.kind === 'budget') {
    (config.budgets[path.name] ??= {})[path.field] = limit(path, value);
    return;
  }
  if (path.kind === 'concurrency') {
    config.concurrency[path.name] = workers(path, value);
    return;
  }
  if (path.kind === 'scan') {
    const parsed = scanValue(path, value);
    if (path.name === 'agents') config.scan.agents = parsed as ScanAgent[];
    else config.scan[path.name] = parsed as number;
    return;
  }
  check(path, value);
  switch (path.kind) {
    case 'prefill':
      config.prefill = value as Prefill;
      return;
    case 'language':
      config.language = value as Language;
      return;
    case 'details':
      config.details = value as DetailsSetting;
      return;
    case 'theme':
      config.theme = value as Theme;
      return;
    case 'agent':
      setAgent(config.agent, path.field, value);
      return;
    case 'stage':
      setAgent((config.stages[path.stage] ??= {}), path.field, value);
      return;
    case 'provider': {
      const provider = (config.providers[path.name] ??= {});
      if (path.field === 'apiKeyEnv') provider.apiKey = { env: value };
      else if (path.field === 'protocol') provider.protocol = value as Protocol;
      else provider[path.field] = value;
    }
  }
}

/** `value` passed `check` for this field. */
function setAgent(setting: AgentSetting, field: (typeof agentFields)[number], value: string) {
  if (field === 'client') setting.client = value as AgentClientName;
  else if (field === 'effort') setting.effort = value as EffortLevel;
  else setting[field] = value;
}

function unsetPath(config: UserConfig, path: Path): boolean {
  const drop = <T extends object>(record: T, key: keyof T) => {
    if (record[key] === undefined) return false;
    delete record[key];
    return true;
  };
  switch (path.kind) {
    case 'prefill':
      return drop(config, 'prefill');
    case 'language':
      return drop(config, 'language');
    case 'details':
      return drop(config, 'details');
    case 'theme':
      return drop(config, 'theme');
    case 'agent':
      return drop(config.agent, path.field);
    case 'stage': {
      const stage = config.stages[path.stage];
      if (!stage || !drop(stage, path.field)) return false;
      if (!Object.keys(stage).length) delete config.stages[path.stage];
      return true;
    }
    case 'provider': {
      const provider = config.providers[path.name];
      if (!provider) return false;
      if (path.field === 'apiKey' || path.field === 'apiKeyEnv') {
        if (provider.apiKey === undefined) return false;
        if ((typeof provider.apiKey === 'object') !== (path.field === 'apiKeyEnv')) return false;
        delete provider.apiKey;
      } else if (!drop(provider, path.field)) return false;
      if (!Object.keys(provider).length) delete config.providers[path.name];
      return true;
    }
    case 'budget': {
      const budget = config.budgets[path.name];
      if (!budget || !drop(budget, path.field)) return false;
      if (!Object.keys(budget).length) delete config.budgets[path.name];
      return true;
    }
    case 'concurrency':
      return drop(config.concurrency, path.name);
    case 'scan':
      return drop(config.scan, path.name);
    case 'source': {
      const sources = config.scan.sources;
      if (!sources || !drop(sources, path.agent)) return false;
      if (!Object.keys(sources).length) delete config.scan.sources;
      return true;
    }
    case 'service': {
      const service = config.service;
      if (!service) return false;
      if (path.field === 'token' || path.field === 'tokenEnv') {
        if (service.token === undefined) return false;
        if ((typeof service.token === 'object') !== (path.field === 'tokenEnv')) return false;
        delete service.token;
      } else if (!drop(service, path.field)) return false;
      if (!Object.keys(service).length) delete config.service;
      return true;
    }
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readAgent(value: unknown, at: (field: string) => Path): AgentSetting {
  if (!object(value)) throw new Error('Expected an agent object');
  const result: AgentSetting = {};
  for (const [field, v] of Object.entries(value)) {
    const path = at(field);
    check(path, v);
    if (path.kind !== 'agent' && path.kind !== 'stage') throw new Error('Unknown agent field');
    setAgent(result, path.field, v);
  }
  return result;
}

export async function readConfig(path = defaultConfigPath()): Promise<UserConfig> {
  const config = emptyConfig();
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return config;
    throw e;
  }
  // JSON parser diagnostics may include a fragment containing an API key.
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('Invalid JSON in ' + path);
  }
  if (!object(data)) throw new Error('Expected a configuration object in ' + path);
  const fail = (what: string) => new Error(`Invalid ${what} in ${path}`);
  try {
    for (const [k, v] of Object.entries(data)) {
      if (retiredKeys.includes(k)) continue;
      switch (k) {
        case 'prefill':
        case 'language':
        case 'details':
        case 'theme':
          setPath(config, { kind: k }, v);
          break;
        case 'agent':
          config.agent = readAgent(v, (field) => keyPath('agent.' + field));
          break;
        case 'stages':
          if (!object(v)) throw fail('stages');
          for (const [stage, setting] of Object.entries(v)) {
            const known = STAGES.find((s) => s === stage);
            if (!known) throw fail('stage ' + stage);
            const target = readAgent(setting, (field) => keyPath(`stage.${stage}.${field}`));
            if (Object.keys(target).length) config.stages[known] = target;
          }
          break;
        case 'providers':
          if (!object(v)) throw fail(k);
          for (const [name, entry] of Object.entries(v)) {
            if (!CONFIG_NAME.test(name) || !object(entry)) throw fail('provider ' + name);
            const prefix = 'provider.' + name + '.';
            for (const [field, value] of Object.entries(entry)) {
              if (field === 'apiKey' && object(value)) {
                if (Object.keys(value).length !== 1 || !Object.hasOwn(value, 'env'))
                  throw fail('apiKey of ' + name);
                setPath(config, keyPath(prefix + 'apiKeyEnv'), value.env);
              } else if (field === 'apiKeyEnv') throw fail('field apiKeyEnv');
              else setPath(config, keyPath(prefix + field), value);
            }
            config.providers[name] ??= {};
          }
          break;
        case 'budgets':
          if (!object(v)) throw fail('budgets');
          for (const [name, entry] of Object.entries(v)) {
            if (!BUDGETS.some((b) => b === name) || !object(entry)) throw fail('budget ' + name);
            for (const [field, value] of Object.entries(entry))
              setPath(config, keyPath(`budget.${name}.${field}`), value);
          }
          break;
        case 'concurrency':
          if (!object(v)) throw fail('concurrency');
          for (const [name, value] of Object.entries(v)) {
            if (!CONCURRENCY.some((c) => c === name)) throw fail('concurrency ' + name);
            setPath(config, keyPath('concurrency.' + name), value);
          }
          break;
        case 'scan':
          if (!object(v)) throw fail('scan');
          for (const [name, value] of Object.entries(v)) {
            if (name === 'sources') {
              if (!object(value)) throw fail('scan sources');
              for (const [agent, folders] of Object.entries(value)) {
                const path = keyPath(`scan.sources.${agent}`);
                if (path.kind !== 'source' || path.agent !== agent)
                  throw fail('scan source ' + agent);
                setPath(config, path, folders);
              }
              continue;
            }
            if (!SCAN_FIELDS.some((f) => f === name)) throw fail('scan ' + name);
            setPath(config, keyPath('scan.' + name), value);
          }
          break;
        case 'service':
          if (!object(v)) throw fail('service');
          for (const [field, value] of Object.entries(v)) {
            if (field === 'token' && object(value)) {
              if (Object.keys(value).length !== 1 || !Object.hasOwn(value, 'env'))
                throw fail('service token');
              setPath(config, keyPath('service.tokenEnv'), value.env);
            } else if (['url', 'token', 'profile', 'default'].includes(field))
              setPath(config, keyPath('service.' + field), value);
            else throw fail('service field ' + field);
          }
          break;
        default:
          throw new Error('Unknown top-level key in ' + path);
      }
    }
  } catch (error) {
    // Validation messages never echo a value, so they cannot leak a key.
    throw error instanceof Error && error.message.includes(path)
      ? error
      : new Error(`${(error as Error).message} (${path})`);
  }
  return config;
}

/** The file's JSON form: empty sections are left out. */
export function serializeConfig(config: UserConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (config.prefill) out.prefill = config.prefill;
  if (config.language) out.language = config.language;
  if (config.details) out.details = config.details;
  if (config.theme) out.theme = config.theme;
  if (Object.keys(config.agent).length) out.agent = { ...config.agent };
  const stages = STAGES.filter((s) => config.stages[s] && Object.keys(config.stages[s]).length);
  if (stages.length) out.stages = Object.fromEntries(stages.map((s) => [s, config.stages[s]]));
  if (Object.keys(config.providers).length) out.providers = { ...config.providers };
  const budgets = BUDGETS.filter((b) => Object.keys(config.budgets[b] ?? {}).length);
  if (budgets.length) out.budgets = Object.fromEntries(budgets.map((b) => [b, config.budgets[b]]));
  const concurrency = CONCURRENCY.filter((c) => config.concurrency[c] !== undefined);
  if (concurrency.length)
    out.concurrency = Object.fromEntries(concurrency.map((c) => [c, config.concurrency[c]]));
  const scan: Record<string, unknown> = Object.fromEntries(
    SCAN_FIELDS.filter((f) => config.scan[f] !== undefined).map((f) => [f, config.scan[f]]),
  );
  const sources = SCAN_AGENTS.filter((a) => config.scan.sources?.[a]);
  if (sources.length)
    scan.sources = Object.fromEntries(sources.map((a) => [a, config.scan.sources![a]]));
  if (Object.keys(scan).length) out.scan = scan;
  const service = config.service;
  if (service && Object.keys(service).length)
    out.service = {
      ...(service.url ? { url: service.url } : {}),
      ...(service.token !== undefined ? { token: service.token } : {}),
      ...(service.profile ? { profile: service.profile } : {}),
      ...(service.default !== undefined ? { default: service.default } : {}),
    };
  return out;
}

function entries(config: UserConfig) {
  const result = new Map<string, string>();
  if (config.prefill) result.set('prefill', config.prefill);
  if (config.language) result.set('language', config.language);
  if (config.details) result.set('details', config.details);
  if (config.theme) result.set('theme', config.theme);
  for (const field of agentFields) {
    const value = config.agent[field];
    if (value) result.set('agent.' + field, value);
  }
  for (const stage of STAGES)
    for (const field of agentFields) {
      const value = config.stages[stage]?.[field];
      if (value) result.set(`stage.${stage}.${field}`, value);
    }
  for (const [name, provider] of Object.entries(config.providers))
    for (const [field, value] of Object.entries(provider)) {
      const prefix = 'provider.' + name + '.';
      if (typeof value === 'string') result.set(prefix + field, value);
      else result.set(prefix + 'apiKeyEnv', (value as { env: string }).env);
    }
  for (const name of BUDGETS)
    for (const [field, value] of Object.entries(config.budgets[name] ?? {}))
      result.set(`budget.${name}.${field}`, String(value));
  for (const name of CONCURRENCY) {
    const value = config.concurrency[name];
    if (value !== undefined) result.set('concurrency.' + name, String(value));
  }
  for (const name of SCAN_FIELDS) {
    const value = config.scan[name];
    if (value !== undefined) result.set('scan.' + name, String(value));
  }
  for (const agent of SCAN_AGENTS) {
    const folders = config.scan.sources?.[agent];
    if (folders) result.set('scan.sources.' + agent, folders.join(delimiter));
  }
  const service = config.service;
  if (service?.url) result.set('service.url', service.url);
  if (typeof service?.token === 'string') result.set('service.token', service.token);
  else if (service?.token) result.set('service.tokenEnv', service.token.env);
  if (service?.profile) result.set('service.profile', service.profile);
  if (service?.default !== undefined) result.set('service.default', String(service.default));
  return result;
}

export const defaultConfigPath = () => join(homedir(), '.tracemetis', 'config.json');

/**
 * Replace the configuration under its lock. `change` edits the current settings in place and
 * returns false to leave the file untouched.
 */
export async function writeConfig(
  path: string,
  change: (config: UserConfig) => boolean | UserConfig,
): Promise<boolean> {
  const lock = path + '.lock';
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // Hold the lock from the read through the atomic replacement, as git config does.
  const handle = await open(lock, 'wx', 0o600).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'EEXIST') throw new Error('Configuration is locked: ' + lock);
    throw e;
  });
  let committed = false;
  try {
    try {
      let config = await readConfig(path);
      const result = change(config);
      if (result === false) return false;
      if (result !== true) config = result;
      await handle.writeFile(JSON.stringify(serializeConfig(config), null, 2) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(lock, path);
    committed = true;
    return true;
  } finally {
    if (!committed) await unlink(lock);
  }
}

/** Applies `key=value` with the same validation as `tracemetis config set`. */
export function setConfigValue(config: UserConfig, key: string, value: unknown): void {
  setPath(config, keyPath(key), value);
}

/** Removes `key` as `tracemetis config unset` does; false when it was not set. */
export function unsetConfigValue(config: UserConfig, key: string): boolean {
  return unsetPath(config, keyPath(key));
}

function update(key: string, value: string | undefined): Promise<boolean> {
  return writeConfig(defaultConfigPath(), (config) => {
    const path = keyPath(key);
    if (value === undefined) return unsetPath(config, path);
    setPath(config, path, value);
    return true;
  });
}

export async function runConfig(input: readonly string[], output: CliOutput): Promise<number> {
  const args = [...input];
  let action = args.shift();
  if (!action || action === '--help' || action === '-h') {
    output.stdout(usage);
    return action ? 0 : 2;
  }
  const actions = ['list', 'get', 'set', 'unset'];
  if (action === '-l') action = 'list';
  else if (action.startsWith('--') && actions.includes(action.slice(2))) action = action.slice(2);
  else if (!actions.includes(action)) {
    args.unshift(action);
    action = args.length === 1 ? 'get' : 'set';
  }
  const fromStdin = action === 'set' && args[0] === '--stdin';
  if (fromStdin) args.shift();
  const expected = action === 'list' ? 0 : action === 'set' && !fromStdin ? 2 : 1;
  if (args.length !== expected) {
    output.stderr(usage);
    return 2;
  }
  try {
    if (action === 'list') {
      const all = entries(await readConfig());
      for (const key of [...all.keys()].sort())
        output.stdout(
          key +
            '=' +
            (key.endsWith('.apiKey') || key === 'service.token' ? '[redacted]' : all.get(key)) +
            '\n',
        );
      return 0;
    }
    const key = args[0]!;
    const path = keyPath(key);
    if (action === 'get') {
      const value = entries(await readConfig()).get(label(path));
      if (value === undefined) return 1;
      output.stdout(value + '\n');
      return 0;
    }
    let value = args[1];
    if (fromStdin) {
      process.stdin.setEncoding('utf8');
      let text = '';
      for await (const chunk of process.stdin) text += chunk;
      value = text.replace(/\r?\n$/u, '');
    }
    return (await update(key, value)) ? 0 : 1;
  } catch (error) {
    output.stderr('TraceMetis: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  }
}

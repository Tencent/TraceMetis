import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { ModelChoice } from '@tracemetis/model-anyagent';
import { EFFORTS } from './config.js';

const VALID_EFFORTS: ReadonlySet<string> = new Set(EFFORTS);
const knownEfforts = (values: readonly string[]): string[] => {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    const level = raw.trim().toLowerCase();
    if (VALID_EFFORTS.has(level) && !seen.has(level)) {
      seen.add(level);
      result.push(level);
    }
  }
  return result;
};

export interface CodexLocalProvider {
  readonly id: string;
  readonly name?: string;
  readonly baseUrl?: string;
  readonly envKey?: string;
  readonly requiresOpenaiAuth?: boolean;
}

export interface CodexLocalCatalog {
  readonly defaultModel?: string;
  readonly defaultEffort?: string;
  readonly modelProvider?: string;
  readonly provider?: CodexLocalProvider;
  readonly catalogPath?: string;
  readonly defaultEfforts: readonly string[];
  readonly models: readonly ModelChoice[];
}

export interface ClaudeLocalCatalog {
  readonly defaultModel?: string;
  readonly defaultEffort?: string;
  readonly hasLocalAuth: boolean;
  readonly authSource?: 'local-config' | 'env';
  readonly authDetail?: string;
  readonly defaultEfforts: readonly string[];
  readonly models: readonly ModelChoice[];
}

function unquoteTomlValue(raw: string): string {
  const stripped = raw.replace(/\s+#.*$/, '').trim();
  if (
    (stripped.startsWith('"') && stripped.endsWith('"')) ||
    (stripped.startsWith("'") && stripped.endsWith("'"))
  ) {
    return stripped.slice(1, -1);
  }
  return stripped;
}

function parseTomlStringArray(raw: string): string[] {
  const results: string[] = [];
  const pattern = /"([^"]+)"|'([^']+)'/g;
  let match = pattern.exec(raw);
  while (match) {
    const value = (match[1] ?? match[2] ?? '').trim();
    if (value) results.push(value);
    match = pattern.exec(raw);
  }
  return results;
}

export function parseCliHelpEfforts(
  helpRaw: string | null,
  fallback: readonly string[],
): readonly string[] {
  if (helpRaw) {
    const match = /--effort[^\n]*\n?\s*\(([^)]+)\)/.exec(helpRaw);
    if (match?.[1]) {
      const values = knownEfforts(match[1].split(/[|,\s]+/));
      if (values.length > 0) return values;
    }
  }
  return fallback;
}

function parseProviderSection(header: string): string | undefined {
  const match = /^model_providers\.(?:"([^"]+)"|'([^']+)'|([^\]]+))$/.exec(header);
  if (!match) return undefined;
  const name = (match[1] ?? match[2] ?? match[3] ?? '').trim();
  return name || undefined;
}

export function parseCodexLocalConfig(
  configToml: string | null,
  catalogJsonRaw: string | null,
): CodexLocalCatalog {
  let defaultModel: string | undefined;
  let defaultEffort: string | undefined;
  let modelProvider: string | undefined;
  let catalogPath: string | undefined;
  let desktopEfforts: string[] = [];
  const providers = new Map<
    string,
    {
      name?: string;
      baseUrl?: string;
      envKey?: string;
      requiresOpenaiAuth?: boolean;
    }
  >();

  if (configToml) {
    let section = '';
    for (const rawLine of configToml.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('[')) {
        section = line.replace(/^\[+|\]+$/g, '').trim();
        continue;
      }
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      const rawValue = line.slice(eq + 1).trim();
      if (!section) {
        if (key === 'model') defaultModel = unquoteTomlValue(rawValue) || undefined;
        else if (key === 'model_reasoning_effort') {
          const level = unquoteTomlValue(rawValue).toLowerCase();
          defaultEffort = VALID_EFFORTS.has(level) ? level : undefined;
        } else if (key === 'model_provider')
          modelProvider = unquoteTomlValue(rawValue) || undefined;
        else if (key === 'model_catalog_json')
          catalogPath = unquoteTomlValue(rawValue) || undefined;
      } else if (section === 'desktop' && key === 'enabled-reasoning-efforts') {
        desktopEfforts = parseTomlStringArray(rawValue);
      } else {
        const providerId = parseProviderSection(section);
        if (providerId) {
          const current = providers.get(providerId) ?? {};
          if (key === 'name') {
            const parsed = unquoteTomlValue(rawValue);
            if (parsed) current.name = parsed;
          } else if (key === 'base_url') {
            const parsed = unquoteTomlValue(rawValue);
            if (parsed) current.baseUrl = parsed;
          } else if (key === 'env_key') {
            const parsed = unquoteTomlValue(rawValue);
            if (parsed) current.envKey = parsed;
          } else if (key === 'requires_openai_auth') {
            const normalized = unquoteTomlValue(rawValue).toLowerCase();
            if (normalized === 'true') current.requiresOpenaiAuth = true;
            else if (normalized === 'false') current.requiresOpenaiAuth = false;
          }
          providers.set(providerId, current);
        }
      }
    }
  }

  const defaultEfforts =
    knownEfforts(desktopEfforts).length > 0
      ? knownEfforts(desktopEfforts)
      : ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const models: ModelChoice[] = [];
  const seen = new Set<string>();

  if (catalogJsonRaw) {
    try {
      const parsed = JSON.parse(catalogJsonRaw) as {
        models?: Array<{
          slug?: string;
          id?: string;
          display_name?: string;
          description?: string;
          default_reasoning_level?: string | null;
          supported_reasoning_levels?: Array<
            string | { effort?: string; reasoningEffort?: string }
          >;
        }>;
      };
      for (const item of parsed.models ?? []) {
        const id = (item.slug ?? item.id ?? '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const supportedEfforts = knownEfforts(
          (item.supported_reasoning_levels ?? []).map((level) =>
            typeof level === 'string' ? level : (level?.reasoningEffort ?? level?.effort ?? ''),
          ),
        );
        const name = item.display_name?.trim();
        const description = item.description?.trim();
        const rawDefaultEffort = item.default_reasoning_level?.trim().toLowerCase();
        const itemDefaultEffort =
          rawDefaultEffort && VALID_EFFORTS.has(rawDefaultEffort) ? rawDefaultEffort : undefined;
        models.push({
          id,
          ...(name && name !== id ? { name } : {}),
          ...(description ? { description } : {}),
          ...(id === defaultModel ? { isDefault: true } : {}),
          supportedEfforts: supportedEfforts.length > 0 ? supportedEfforts : defaultEfforts,
          ...(itemDefaultEffort ? { defaultEffort: itemDefaultEffort } : {}),
        });
      }
    } catch {
      // Ignore malformed local catalog files.
    }
  }

  if (defaultModel && !seen.has(defaultModel)) {
    models.unshift({
      id: defaultModel,
      isDefault: true,
      supportedEfforts: defaultEfforts,
      ...(defaultEffort ? { defaultEffort } : {}),
    });
  } else if (defaultModel) {
    const idx = models.findIndex((entry) => entry.id === defaultModel);
    if (idx > 0) {
      const [found] = models.splice(idx, 1);
      models.unshift({ ...found!, isDefault: true });
    }
  }

  const activeProviderData = modelProvider ? providers.get(modelProvider) : undefined;
  const provider: CodexLocalProvider | undefined =
    modelProvider && (activeProviderData || modelProvider !== 'openai')
      ? { id: modelProvider, ...activeProviderData }
      : undefined;

  return {
    ...(defaultModel ? { defaultModel } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(modelProvider ? { modelProvider } : {}),
    ...(provider ? { provider } : {}),
    ...(catalogPath ? { catalogPath } : {}),
    defaultEfforts,
    models,
  };
}

const CLAUDE_CLOUD_FLAGS = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'CLAUDE_CODE_USE_GATEWAY',
  'CLAUDE_CODE_USE_MANTLE',
] as const;

const truthyEnv = (value: string | undefined): boolean =>
  Boolean(value && !['0', 'false', 'no', 'off'].includes(value.trim().toLowerCase()));

export function parseClaudeLocalConfig(
  settingsJsonRaw: string | null,
  helpRaw: string | null,
  env: NodeJS.ProcessEnv = process.env,
): ClaudeLocalCatalog {
  const defaultEfforts = parseCliHelpEfforts(helpRaw, ['low', 'medium', 'high', 'xhigh', 'max']);
  let defaultModel: string | undefined;
  let defaultEffort: string | undefined;
  let settingsEnv: Record<string, string> = {};
  const models: ModelChoice[] = [];
  const seen = new Set<string>();

  const add = (id: string | undefined, name?: string, isDefault?: boolean) => {
    const clean = id?.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    models.push({
      id: clean,
      ...(name && name !== clean ? { name } : {}),
      ...(isDefault ? { isDefault: true } : {}),
      supportedEfforts: defaultEfforts,
      ...(defaultEffort ? { defaultEffort } : {}),
    });
  };

  if (settingsJsonRaw) {
    try {
      const settings = JSON.parse(settingsJsonRaw) as {
        model?: unknown;
        effortLevel?: unknown;
        availableModels?: unknown;
        env?: Record<string, unknown>;
      };
      if (typeof settings.effortLevel === 'string' && settings.effortLevel.trim())
        defaultEffort = settings.effortLevel.trim();
      if (typeof settings.model === 'string' && settings.model.trim()) {
        defaultModel = settings.model.trim();
        add(defaultModel, undefined, true);
      }
      if (Array.isArray(settings.availableModels)) {
        for (const item of settings.availableModels) {
          if (typeof item === 'string') add(item);
        }
      }
      if (settings.env && typeof settings.env === 'object') {
        settingsEnv = Object.fromEntries(
          Object.entries(settings.env)
            .filter(([, val]) => typeof val === 'string' && val.trim().length > 0)
            .map(([key, val]) => [key, (val as string).trim()]),
        );
      }
      add(settingsEnv.ANTHROPIC_DEFAULT_OPUS_MODEL, 'Opus default');
      add(settingsEnv.ANTHROPIC_DEFAULT_SONNET_MODEL, 'Sonnet default');
      add(settingsEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'Haiku default');
      add(settingsEnv.ANTHROPIC_SMALL_FAST_MODEL, 'Small / Fast');
    } catch {
      // Ignore malformed settings.json.
    }
  }

  const hasSettingsAuth = Boolean(
    settingsEnv.ANTHROPIC_API_KEY ||
    settingsEnv.ANTHROPIC_AUTH_TOKEN ||
    settingsEnv.CLAUDE_CODE_OAUTH_TOKEN ||
    CLAUDE_CLOUD_FLAGS.some((flag) => truthyEnv(settingsEnv[flag])),
  );
  const hasEnvAuth = Boolean(
    env.ANTHROPIC_API_KEY?.trim() ||
    env.ANTHROPIC_AUTH_TOKEN?.trim() ||
    env.CLAUDE_CODE_OAUTH_TOKEN?.trim() ||
    CLAUDE_CLOUD_FLAGS.some((flag) => truthyEnv(env[flag])),
  );

  let authSource: 'local-config' | 'env' | undefined;
  let authDetail: string | undefined;
  if (hasSettingsAuth) {
    authSource = 'local-config';
    authDetail = settingsEnv.ANTHROPIC_BASE_URL
      ? 'Configured via ~/.claude/settings.json (custom endpoint)'
      : 'Configured via ~/.claude/settings.json';
  } else if (hasEnvAuth) {
    authSource = 'env';
    authDetail = env.ANTHROPIC_BASE_URL?.trim()
      ? 'Configured via environment (custom endpoint)'
      : 'Configured via environment credentials';
  }

  return {
    ...(defaultModel ? { defaultModel } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    hasLocalAuth: hasSettingsAuth || hasEnvAuth,
    ...(authSource ? { authSource } : {}),
    ...(authDetail ? { authDetail } : {}),
    defaultEfforts,
    models,
  };
}

async function readOptionalText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

function resolveCatalogPath(rawPath: string, codexHome: string, homeDir: string): string {
  if (rawPath === '~') return homeDir;
  if (rawPath.startsWith('~/')) return join(homeDir, rawPath.slice(2));
  if (isAbsolute(rawPath)) return rawPath;
  return resolve(codexHome, rawPath);
}

export async function readCodexLocalCatalog(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): Promise<{ readonly catalog: CodexLocalCatalog; readonly hasConfigFile: boolean }> {
  const codexHome = env.CODEX_HOME?.trim() || join(homeDir, '.codex');
  const configToml = await readOptionalText(join(codexHome, 'config.toml'));
  const prelim = parseCodexLocalConfig(configToml, null);
  const catalogJsonRaw = prelim.catalogPath
    ? await readOptionalText(resolveCatalogPath(prelim.catalogPath, codexHome, homeDir))
    : null;
  return {
    catalog: parseCodexLocalConfig(configToml, catalogJsonRaw),
    hasConfigFile: configToml !== null,
  };
}

export async function readClaudeLocalCatalog(
  helpRaw: string | null,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): Promise<{ readonly catalog: ClaudeLocalCatalog; readonly hasSettingsFile: boolean }> {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim() || join(homeDir, '.claude');
  const settingsRaw = await readOptionalText(join(configDir, 'settings.json'));
  return {
    catalog: parseClaudeLocalConfig(settingsRaw, helpRaw, env),
    hasSettingsFile: settingsRaw !== null,
  };
}

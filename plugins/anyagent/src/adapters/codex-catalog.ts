import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { ModelChoice } from '../core/types.js';

const VALID_EFFORTS: ReadonlySet<string> = new Set([
  'off',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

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

function stripTomlComment(raw: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return raw.slice(0, i);
    }
  }
  return raw;
}

function unquoteTomlValue(raw: string): string {
  const stripped = stripTomlComment(raw).trim();
  if (stripped.startsWith('"') && stripped.endsWith('"') && stripped.length >= 2) {
    return stripped
      .slice(1, -1)
      .replace(/\\([\\"nrt])/g, (_, ch: string) =>
        ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch,
      );
  }
  if (stripped.startsWith("'") && stripped.endsWith("'") && stripped.length >= 2) {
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

function parseProviderSection(header: string): string | undefined {
  const match = /^model_providers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))$/.exec(header);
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
    const lines = configToml.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = stripTomlComment(lines[i]!).trim();
      if (!line) continue;
      if (line.startsWith('[')) {
        section = line.replace(/^\[+|\]+$/g, '').trim();
        continue;
      }
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let rawValue = line.slice(eq + 1).trim();
      if (rawValue.startsWith('[') && !rawValue.includes(']')) {
        while (i + 1 < lines.length && !rawValue.includes(']')) {
          i++;
          rawValue += ' ' + stripTomlComment(lines[i]!).trim();
        }
      }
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
    if (idx >= 0) {
      const [found] = models.splice(idx, 1);
      models.unshift({
        ...found!,
        isDefault: true,
        ...(!found!.defaultEffort && defaultEffort ? { defaultEffort } : {}),
      });
    }
  }

  const activeProviderData = modelProvider ? providers.get(modelProvider) : undefined;
  const provider: CodexLocalProvider | undefined =
    modelProvider && activeProviderData?.baseUrl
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

async function readOptionalText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

function resolveCatalogPath(rawPath: string, codexHome: string, homeDir: string): string {
  if (rawPath === '~') return homeDir;
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) return join(homeDir, rawPath.slice(2));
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

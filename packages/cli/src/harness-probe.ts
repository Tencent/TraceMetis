import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ModelChoice } from '@tracemetis/model-anyagent';
import { EFFORTS } from './config.js';

export {
  parseCodexLocalConfig,
  readCodexLocalCatalog,
  type CodexLocalCatalog,
  type CodexLocalProvider,
} from '@tracemetis/model-anyagent';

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

export interface ClaudeLocalCatalog {
  readonly defaultModel?: string;
  readonly defaultEffort?: string;
  readonly hasLocalAuth: boolean;
  readonly authSource?: 'local-config' | 'env';
  readonly authDetail?: string;
  readonly defaultEfforts: readonly string[];
  readonly models: readonly ModelChoice[];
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
      if (typeof settings.effortLevel === 'string' && settings.effortLevel.trim()) {
        const normalized = settings.effortLevel.trim().toLowerCase();
        defaultEffort = VALID_EFFORTS.has(normalized) ? normalized : undefined;
      }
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

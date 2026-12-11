import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { CliOutput } from './index.js';
import { t, type MessageLanguage } from './locales.gen.js';
import { defaultWorkDirectory } from './paths.js';

/** Exit status of a command refused because its environment would make it fail partway. */
export const RESTRICTED_EXIT = 3;
export const RESTRICTED_CODE = 'TRACEMETIS_RESTRICTED_ENVIRONMENT';

/** Set by the delete-protection hook that CodeBuddy and WorkBuddy agent shells preload. */
const SAFE_DELETE_HOOK = '__CODEBUDDY_NODE_SAFE_DELETE_SHIM_LOADED__';
const SAFE_DELETE_MARKER = '[safe-delete]';
const DENIED = ['EACCES', 'EPERM', 'EROFS'];

/**
 * Whether a failure comes from the computer rather than from one input: a guarded deletion, a
 * full disk, or the work directory refusing writes. Every other input would fail the same way.
 */
export function environmentFailure(message: string, workDirectory: string): boolean {
  if (message.includes(SAFE_DELETE_MARKER) || message.startsWith('ENOSPC:')) return true;
  return (
    DENIED.some((code) => message.startsWith(code + ':')) &&
    (message.includes(workDirectory) || message.endsWith(', fsync'))
  );
}

function host(env: NodeJS.ProcessEnv): string | undefined {
  if (env.CODEBUDDY_SESSION_ID) return 'CodeBuddy / WorkBuddy';
  if (env.CURSOR_SANDBOX) return 'Cursor';
  if (env.CODEX_SANDBOX) return 'Codex';
  if (env.CLAUDECODE) return 'Claude Code';
  return undefined;
}

const quote = (arg: string) =>
  /^[\w@%+=:,./-]+$/u.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;

function workDirectoryOf(args: readonly string[]): string {
  const at = args.indexOf('--work-dir');
  const given = at >= 0 ? args[at + 1] : args.find((a) => a.startsWith('--work-dir='))?.slice(11);
  return given ? resolve(given) : defaultWorkDirectory();
}

async function language(env: NodeJS.ProcessEnv): Promise<MessageLanguage> {
  const { defaultConfigPath, readConfig } = await import('./config.js');
  const saved = (await readConfig(defaultConfigPath()).catch(() => undefined))?.uiLanguage;
  if (saved === 'en' || saved === 'zh') return saved;
  return /^zh/iu.test(env.LC_ALL || env.LC_MESSAGES || env.LANG || '') ? 'zh' : 'en';
}

async function unwritable(directory: string): Promise<string | undefined> {
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, '.write-check'), '', { mode: 0o600 });
    return undefined;
  } catch (error) {
    if (!DENIED.includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Refuses a command that an agent sandbox would make fail partway, before it writes anything:
 * the work directory cannot be written, or a hook guards every deletion. Prints why, and what to
 * run instead, for the person and for an agent reading the output. Returns the exit status of a
 * refused command, or undefined to go on.
 */
export async function checkEnvironment(
  args: readonly string[],
  output: CliOutput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number | undefined> {
  const command = args[0];
  if (args.includes('--help') || args.includes('-h')) return undefined;
  const directory = workDirectoryOf(args);
  let reason: 'safeDelete' | 'readOnly' | undefined;
  let detail = '';
  if (
    (globalThis as Record<string, unknown>)[SAFE_DELETE_HOOK] === true &&
    env.TRACEMETIS_ALLOW_SAFE_DELETE !== '1'
  )
    reason = 'safeDelete';
  else if (command === 'web') {
    const denied = await unwritable(directory);
    if (denied !== undefined) [reason, detail] = ['readOnly', denied];
  }
  if (!reason) return undefined;
  const lang = await language(env);
  const from = host(env);
  output.stderr(
    [
      t('environment.title', { code: RESTRICTED_CODE }, lang),
      reason === 'safeDelete'
        ? t('environment.safeDelete', {}, lang)
        : t('environment.readOnly', { directory, detail }, lang),
      ...(from ? [t('environment.host', { host: from }, lang)] : []),
      '',
      t('environment.fix', { command: ['tracemetis', ...args].map(quote).join(' ') }, lang),
      t('environment.agent', {}, lang),
      ...(reason === 'safeDelete' ? [t('environment.override', {}, lang)] : []),
    ].join('\n') + '\n',
  );
  return RESTRICTED_EXIT;
}

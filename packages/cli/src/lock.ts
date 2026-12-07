import { randomUUID } from 'node:crypto';
import { open, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { CliOutput } from './index.js';

/** A lock file still without a pid this long after it was written belongs to a process that died writing it. */
const UNWRITTEN_MS = 60_000;

/** Locks this process holds. A lock with this process's pid that is not here was left by an earlier run in it. */
const held = new Set<string>();

export function alive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Whether the process recorded in the lock file `path` as `pid` still holds it. */
export function holds(path: string, pid: unknown): boolean {
  return pid === process.pid ? held.has(resolve(path)) : alive(pid);
}

function recordedPid(text: string): number | undefined {
  try {
    const pid = (JSON.parse(text) as { pid?: unknown }).pid;
    return typeof pid === 'number' ? pid : undefined;
  } catch {
    return undefined;
  }
}

async function abandoned(path: string): Promise<boolean | undefined> {
  const [text, info] = await Promise.all([
    readFile(path, 'utf8').catch(() => undefined),
    stat(path).catch(() => undefined),
  ]);
  if (text === undefined || !info) return undefined;
  const pid = recordedPid(text);
  if (pid === undefined) return Date.now() - info.mtimeMs > UNWRITTEN_MS;
  return !holds(path, pid);
}

/**
 * Creates the lock file `path` for this process with `details` and its pid. A lock whose process
 * has ended is taken over in place, without removing it, so a lock that could not be removed
 * never blocks the next run. Returns false while a running process holds it.
 */
export async function acquireLock(
  path: string,
  details: Readonly<Record<string, unknown>> = {},
): Promise<boolean> {
  const key = resolve(path);
  const content = JSON.stringify({ ...details, pid: process.pid });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(path, 'wx', 0o600);
      try {
        await handle.writeFile(content);
      } finally {
        await handle.close();
      }
      held.add(key);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stale = await abandoned(path);
    // Removed between the two checks: try to create it again.
    if (stale === undefined) continue;
    if (!stale) return false;
    const temporary = path + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
    try {
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    // Two processes taking over the same lock: the last rename wins.
    if (recordedPid(await readFile(path, 'utf8')) !== process.pid) return false;
    held.add(key);
    return true;
  }
  return false;
}

/**
 * Removes a lock this process holds. A lock that cannot be removed, for example because a
 * sandbox guards deletions, is left for the next run to take over and does not fail this one.
 */
export async function releaseLock(path: string, output?: CliOutput): Promise<void> {
  held.delete(resolve(path));
  try {
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    output?.stderr(
      `Warning: could not remove the lock ${path} (${error instanceof Error ? error.message : String(error)}); the next run takes it over.\n`,
    );
  }
}

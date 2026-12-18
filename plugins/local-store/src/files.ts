import { mkdir, open, readdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const UNSUPPORTED_DIRECTORY_SYNC = ['EPERM', 'EINVAL', 'EBADF', 'ENOTSUP', 'EOPNOTSUPP'];

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

export async function writeFileAndSync(path: string, content: Uint8Array | string): Promise<void> {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(content);
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return;
  let directory;
  try {
    directory = await open(path, 'r');
  } catch (error) {
    if (hasCode(error, 'EISDIR')) return;
    throw error;
  }
  try {
    await directory.sync();
  } catch (error) {
    if (!UNSUPPORTED_DIRECTORY_SYNC.some((code) => hasCode(error, code))) throw error;
  } finally {
    await directory.close();
  }
}

export async function createDirectory(path: string): Promise<void> {
  const firstCreated = await mkdir(path, { recursive: true, mode: 0o700 });
  if (!firstCreated) return;
  const stop = resolve(firstCreated);
  // Persist the new directory entries up to the first existing ancestor.
  for (let current = resolve(path); ;) {
    const parent = dirname(current);
    if (parent === current) return;
    await syncDirectory(parent);
    if (current === stop) return;
    current = parent;
  }
}

export async function latestRevision(directory: string): Promise<number | null> {
  let latest: number | null = null;
  try {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[1-9]\d*$/.test(entry.name)) continue;
      const revision = Number(entry.name);
      if (!Number.isSafeInteger(revision)) throw new Error('Invalid checkpoint revision on disk');
      if (latest === null || revision > latest) latest = revision;
    }
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
  return latest;
}

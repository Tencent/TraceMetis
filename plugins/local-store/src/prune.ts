import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { hasCode } from './files.js';

/** Artifacts younger than this may belong to a run that has not committed its checkpoint. */
const RECENT_MS = 60 * 60 * 1000;

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

async function names(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if (hasCode(error, 'ENOENT') || hasCode(error, 'ENOTDIR')) return [];
    throw error;
  }
}

/** Bytes of a file or of everything below a folder; symbolic links count as themselves. */
export async function size(path: string): Promise<number> {
  const info = await lstat(path).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
  if (!info) return 0;
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const name of await names(path)) total += await size(join(path, name));
  return total;
}

/** Unpublished writes, including those a guarded deletion left behind. */
const temporary = (name: string) => name.startsWith('.tmp-');

const revisions = async (directory: string) =>
  (await names(directory)).filter((name) => /^[1-9]\d*$/.test(name));

/** The content hashes a checkpoint document refers to. */
function references(document: unknown): string[] {
  const checkpoint = (document as { checkpoint?: unknown }).checkpoint as
    | {
        artifacts?: { ref?: { contentHash?: unknown } }[];
        stages?: { attempts?: { output?: { contentHash?: unknown } }[] }[];
      }
    | undefined;
  if (!checkpoint || !Array.isArray(checkpoint.artifacts) || !Array.isArray(checkpoint.stages))
    throw new Error('Unexpected checkpoint document');
  const hashes = [
    ...checkpoint.artifacts.map((binding) => binding.ref?.contentHash),
    ...checkpoint.stages.flatMap((stage) =>
      (stage.attempts ?? []).map((a) => a.output?.contentHash),
    ),
  ];
  return hashes.filter((hash): hash is string => typeof hash === 'string');
}

/**
 * Removes what the runs `runIds` stored below `workDirectory`: their checkpoints, the project
 * files published for them, and then every artifact no remaining checkpoint refers to. Recent
 * artifacts stay, and none go when a checkpoint cannot be read. `dryRun` only measures.
 * Returns the bytes freed.
 */
export async function removeRuns(
  workDirectory: string,
  runIds: readonly string[],
  options: { readonly dryRun?: boolean; readonly now?: number } = {},
): Promise<number> {
  const root = resolve(workDirectory);
  const dryRun = options.dryRun ?? false;
  const now = options.now ?? Date.now();
  const gone = new Set(runIds.map(digest));
  const owners = new Set(runIds);
  let freed = 0;
  const remove = async (path: string) => {
    freed += await size(path);
    if (!dryRun) await rm(path, { recursive: true, force: true });
  };

  const runs = join(root, 'runs');
  for (const name of await names(runs)) if (gone.has(name)) await remove(join(runs, name));

  const projects = join(root, 'projects');
  for (const project of await names(projects)) {
    if (temporary(project)) continue;
    const directory = join(projects, project);
    const history = join(directory, '.history');
    let left = 0;
    const removed = new Set(['.source', '.history']);
    for (const stem of await names(history)) {
      if (temporary(stem)) continue;
      const folder = join(history, stem);
      const owner = await readFile(join(folder, '.source'), 'utf8').catch(() => undefined);
      if (owner === undefined || !owners.has(owner)) {
        left++;
        continue;
      }
      for (const revision of await revisions(folder))
        for (const file of await names(join(folder, revision))) {
          if (removed.has(file)) continue;
          removed.add(file);
          await remove(join(directory, file));
        }
      await remove(folder);
    }
    // A project whose every session went keeps nothing but its marker.
    if (
      removed.size > 2 &&
      !left &&
      (await names(directory)).every((n) => removed.has(n) || temporary(n))
    )
      if (!dryRun) await rm(directory, { recursive: true, force: true });
  }

  const referenced = new Set<string>();
  try {
    for (const name of await names(runs)) {
      if (gone.has(name)) continue;
      for (const revision of await revisions(join(runs, name))) {
        const file = join(runs, name, revision, 'checkpoint.json');
        for (const hash of references(JSON.parse(await readFile(file, 'utf8'))))
          referenced.add(hash);
      }
    }
  } catch {
    return freed;
  }
  const artifacts = join(root, 'artifacts');
  for (const name of await names(artifacts)) {
    if (!/^[a-f0-9]{64}$/.test(name) || referenced.has(name)) continue;
    const path = join(artifacts, name);
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isFile() || now - info.mtimeMs < RECENT_MS) continue;
    await remove(path);
  }
  return freed;
}

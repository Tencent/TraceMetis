import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  createDirectory,
  hasCode,
  latestRevision,
  syncDirectory,
  writeFileAndSync,
} from './files.js';

function shortHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function safeName(text: string): string {
  const name = Array.from(text, (ch) =>
    ch.charCodeAt(0) < 32 || '<>:"/\\|?*%'.includes(ch)
      ? '%' + ch.charCodeAt(0).toString(16).padStart(2, '0')
      : ch,
  ).join('');
  if (!name || name === '.' || name === '..') return shortHash(text);
  return Buffer.byteLength(name) <= 180
    ? name
    : Array.from(name).slice(0, 36).join('') + '-' + shortHash(text);
}

async function ownerOf(marker: string): Promise<string | undefined> {
  try {
    return await readFile(marker, 'utf8');
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
    return undefined;
  }
}

// Rename onto an existing directory fails with one of these, depending on the platform.
const TAKEN = ['EEXIST', 'ENOTEMPTY', 'EPERM'];

const claims = new Map<string, Promise<unknown>>();

// Claims of one name in this process wait for each other, so only writers in other processes
// can lose a race and have something to remove.
function ownedDirectory(parent: string, name: string, owner: string): Promise<string> {
  const key = join(parent, name);
  const claim = (claims.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(() => publishDirectory(parent, name, owner));
  claims.set(key, claim);
  void claim
    .finally(() => {
      if (claims.get(key) === claim) claims.delete(key);
    })
    .catch(() => {});
  return claim;
}

// Publish the directory together with its identity file, only if the name is still available.
// Nothing is removed unless another writer took the name first: sandboxed agent shells may guard
// every deletion.
async function publishDirectory(parent: string, name: string, owner: string): Promise<string> {
  await createDirectory(parent);
  for (const candidate of [name, name + '-' + shortHash(owner)]) {
    const directory = join(parent, candidate);
    const marker = join(directory, '.source');
    const found = await ownerOf(marker);
    if (found === owner) return directory;
    if (found !== undefined) continue;
    const staged = await mkdtemp(join(parent, '.tmp-'));
    let published = false;
    try {
      await writeFileAndSync(join(staged, '.source'), owner);
      await syncDirectory(staged);
      await rename(staged, directory);
      published = true;
      await syncDirectory(parent);
    } catch (error) {
      if (!TAKEN.some((code) => hasCode(error, code))) throw error;
    } finally {
      if (!published) await rm(staged, { recursive: true, force: true });
    }
    // A directory without an identity file, left by an earlier version, is claimed in place.
    if (!published && (await ownerOf(marker)) === undefined) await claimInPlace(directory, owner);
    if ((await ownerOf(marker)) === owner) return directory;
  }
  throw new Error('Project artifact name is already in use: ' + name);
}

// Link a complete identity file only if the name is still available.
async function claimInPlace(directory: string, owner: string): Promise<void> {
  const temporary = join(directory, '.tmp-' + randomUUID());
  try {
    await writeFileAndSync(temporary, owner);
    try {
      await link(temporary, join(directory, '.source'));
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
    }
    await syncDirectory(directory);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function publishProjectFiles(options: {
  workDirectory: string;
  sourceDirectory: string;
  stem: string;
  runId: string;
  revision: number;
  files: Readonly<Record<string, () => string>>;
}): Promise<{ projectDirectory: string; stem: string }> {
  const { workDirectory, sourceDirectory, runId, revision, files } = options;
  const projectDirectory = await ownedDirectory(
    join(workDirectory, 'projects'),
    safeName(sourceDirectory.replace(/[/\\]/g, '-')),
    sourceDirectory,
  );
  const history = await ownedDirectory(
    join(projectDirectory, '.history'),
    safeName(options.stem),
    runId,
  );
  const stem = basename(history);
  const names = Object.keys(files);
  if (
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    names.some((name) => !/^[a-z][a-z0-9_.-]*$/.test(name))
  )
    throw new Error('Invalid project revision or artifact suffix');
  const committed = join(history, String(revision));
  const exists = await stat(committed).catch((error) => {
    if (!hasCode(error, 'ENOENT')) throw error;
    return undefined;
  });
  if (!exists) {
    const pending = await mkdtemp(join(history, '.tmp-'));
    try {
      for (const suffix of names)
        await writeFileAndSync(join(pending, stem + '.' + suffix), files[suffix]!());
      await syncDirectory(pending);
      try {
        await rename(pending, committed);
      } catch (error) {
        if (!TAKEN.some((code) => hasCode(error, code))) throw error;
        if (!(await stat(committed).catch(() => undefined))?.isDirectory()) throw error;
      }
      await syncDirectory(history);
    } finally {
      await rm(pending, { recursive: true, force: true });
    }
  }
  // Expose regular files that can be opened or edited without changing an archived revision.
  // If a later revision arrives while copying, finish by publishing that revision.
  let latest: number | null;
  do {
    latest = await latestRevision(history);
    if (latest === null) throw new Error('Missing project revision');
    for (const suffix of names) {
      const filename = stem + '.' + suffix;
      const temporary = join(projectDirectory, '.tmp-' + randomUUID());
      try {
        await copyFile(
          join(history, String(latest), filename),
          temporary,
          constants.COPYFILE_FICLONE,
        );
        await rename(temporary, join(projectDirectory, filename));
      } finally {
        await rm(temporary, { force: true });
      }
    }
    await syncDirectory(projectDirectory);
  } while (latest !== (await latestRevision(history)));
  return { projectDirectory, stem };
}

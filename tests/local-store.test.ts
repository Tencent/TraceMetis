import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { test, type TestContext } from 'node:test';
import { LocalArtifactStore, publishProjectFiles } from '@tracemetis/local-store';
import { createDirectory, syncDirectory } from '../plugins/local-store/dist/files.js';

const REAL_PLATFORM = process.platform;
const REAL_OPEN = fs.promises.open;
const REAL_RENAME = fs.promises.rename;

const context = {
  runId: 'run-win-test',
  signal: new AbortController().signal,
  budget: { maxModelCalls: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRepairRounds: 0 },
};

function errno(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

async function scratch(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tracemetis-local-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function patchPlatform(t: TestContext, platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  t.after(() => {
    Object.defineProperty(process, 'platform', { value: REAL_PLATFORM, configurable: true });
  });
}

function patchOpen(
  t: TestContext,
  replacement: (
    original: typeof fs.promises.open,
    ...args: Parameters<typeof fs.promises.open>
  ) => ReturnType<typeof fs.promises.open>,
): void {
  const promises = fs.promises as unknown as { open: typeof fs.promises.open };
  promises.open = ((...args: Parameters<typeof fs.promises.open>) =>
    replacement(REAL_OPEN, ...args)) as typeof fs.promises.open;
  syncBuiltinESMExports();
  t.after(() => {
    promises.open = REAL_OPEN;
    syncBuiltinESMExports();
  });
}

function patchRename(
  t: TestContext,
  replacement: (
    original: typeof fs.promises.rename,
    ...args: Parameters<typeof fs.promises.rename>
  ) => ReturnType<typeof fs.promises.rename>,
): void {
  const promises = fs.promises as unknown as { rename: typeof fs.promises.rename };
  promises.rename = ((...args: Parameters<typeof fs.promises.rename>) =>
    replacement(REAL_RENAME, ...args)) as typeof fs.promises.rename;
  syncBuiltinESMExports();
  t.after(() => {
    promises.rename = REAL_RENAME;
    syncBuiltinESMExports();
  });
}

test('syncDirectory skips directory fsync on win32 without opening the directory', async (t) => {
  const dir = await scratch(t);
  let opened = 0;
  patchPlatform(t, 'win32');
  patchOpen(t, async (original, path, flags, mode) => {
    opened++;
    return original(path, flags, mode);
  });

  await syncDirectory(dir);
  assert.equal(opened, 0);
});

test('syncDirectory ignores unsupported directory fsync errors and still closes the handle', async (t) => {
  const dir = await scratch(t);
  patchPlatform(t, 'linux');

  for (const code of ['EPERM', 'EINVAL', 'EBADF', 'ENOTSUP', 'EOPNOTSUPP']) {
    let closed = false;
    patchOpen(
      t,
      async () =>
        ({
          sync: async () => {
            throw errno(code, `${code}: operation not permitted, fsync`);
          },
          close: async () => {
            closed = true;
          },
        }) as unknown as Awaited<ReturnType<typeof fs.promises.open>>,
    );
    await syncDirectory(dir);
    assert.equal(closed, true, `directory handle must be closed after ${code}`);
  }

  patchOpen(t, async () => {
    throw errno('EISDIR', 'EISDIR: illegal operation on a directory, open');
  });
  await syncDirectory(dir);
});

test('syncDirectory propagates genuine I/O and missing-path errors', async (t) => {
  const dir = await scratch(t);
  patchPlatform(t, 'linux');

  await assert.rejects(() => syncDirectory(join(dir, 'does-not-exist')), { code: 'ENOENT' });

  let closed = false;
  patchOpen(t, async () => {
    return {
      sync: async () => {
        throw errno('EIO', 'EIO: i/o error, fsync');
      },
      close: async () => {
        closed = true;
      },
    } as unknown as Awaited<ReturnType<typeof fs.promises.open>>;
  });

  await assert.rejects(() => syncDirectory(dir), { code: 'EIO' });
  assert.equal(closed, true);
});

test('createDirectory terminates when given an unnormalized or relative path', async (t) => {
  const dir = await scratch(t);
  patchPlatform(t, 'linux');

  const synced: string[] = [];
  patchOpen(t, async (original, path, flags, mode) => {
    synced.push(String(path));
    if (synced.length > 20) throw new Error('createDirectory looped unexpectedly');
    return original(path, flags, mode);
  });

  const unnormalized = `${dir}${sep}.${sep}leaf`;
  await createDirectory(unnormalized);
  assert.equal(fs.existsSync(join(dir, 'leaf')), true);
  assert.deepEqual(synced, [dir]);

  synced.length = 0;
  const realDir = await realpath(dir);
  const cwd = process.cwd();
  process.chdir(realDir);
  try {
    await createDirectory(join('nested', 'leaf'));
  } finally {
    process.chdir(cwd);
  }
  assert.equal(fs.existsSync(join(realDir, 'nested', 'leaf')), true);
  assert.deepEqual(synced, [join(realDir, 'nested'), realDir]);
});

test('LocalArtifactStore and publishProjectFiles succeed when directory fsync fails with EPERM', async (t) => {
  const dir = await scratch(t);
  patchPlatform(t, 'linux');

  let directorySyncAttempts = 0;
  let fileSyncCalls = 0;
  patchOpen(t, async (original, path, flags, mode) => {
    const handle = await original(path, flags, mode);
    const stat = await handle.stat();
    const originalSync = handle.sync.bind(handle);
    handle.sync = async () => {
      if (stat.isDirectory()) {
        directorySyncAttempts++;
        throw errno('EPERM', 'EPERM: operation not permitted, fsync');
      }
      fileSyncCalls++;
      return originalSync();
    };
    return handle;
  });

  const store = new LocalArtifactStore(dir);
  const artifact = await store.write(
    new TextEncoder().encode('hello world'),
    'text/plain',
    context,
  );
  assert.equal(new TextDecoder().decode(await store.read(artifact, context)), 'hello world');

  await store.commitCheckpoint(
    {
      runId: context.runId,
      revision: 1,
      configurationHash: 'test-config',
      artifacts: [{ key: 'sample', ref: artifact }],
      stages: [],
      cursors: [],
    },
    null,
    context,
  );
  const loaded = await store.loadCheckpoint(context.runId, { signal: context.signal });
  assert.equal(loaded?.revision, 1);

  const published = await publishProjectFiles({
    workDirectory: dir,
    sourceDirectory: '/work/sample-project',
    stem: 'session-1',
    runId: context.runId,
    revision: 1,
    files: { json: () => '{"ok":true}\n' },
  });
  assert.equal(
    await readFile(join(published.projectDirectory, published.stem + '.json'), 'utf8'),
    '{"ok":true}\n',
  );
  assert.ok(directorySyncAttempts > 0, 'directory fsync path was exercised');
  assert.ok(fileSyncCalls > 0, 'regular file fsync still executed');
});

test('publishProjectFiles tolerates Windows EPERM on concurrent revision rename, but rethrows genuine EPERM', async (t) => {
  const dir = await scratch(t);

  patchRename(t, async (original, oldPath, newPath) => {
    const target = String(newPath);
    if (basename(target) === '1' && target.includes('.history')) {
      await mkdir(target, { recursive: true });
      await writeFile(join(target, 'race.json'), '{"winner":"other"}\n');
      throw errno(
        'EPERM',
        `EPERM: operation not permitted, rename '${String(oldPath)}' -> '${target}'`,
      );
    }
    return original(oldPath, newPath);
  });

  const published = await publishProjectFiles({
    workDirectory: dir,
    sourceDirectory: '/work/race-project',
    stem: 'race',
    runId: 'run-race-1',
    revision: 1,
    files: { json: () => '{"winner":"self"}\n' },
  });
  assert.equal(
    await readFile(join(published.projectDirectory, published.stem + '.json'), 'utf8'),
    '{"winner":"other"}\n',
  );

  const dir2 = await scratch(t);
  patchRename(t, async (original, oldPath, newPath) => {
    const target = String(newPath);
    if (basename(target) === '1' && target.includes('.history')) {
      throw errno(
        'EPERM',
        `EPERM: operation not permitted, rename '${String(oldPath)}' -> '${target}'`,
      );
    }
    return original(oldPath, newPath);
  });

  await assert.rejects(
    () =>
      publishProjectFiles({
        workDirectory: dir2,
        sourceDirectory: '/work/denied-project',
        stem: 'denied',
        runId: 'run-denied-1',
        revision: 1,
        files: { json: () => '{"ok":true}\n' },
      }),
    { code: 'EPERM' },
  );

  const dir3 = await scratch(t);
  patchRename(t, async (original, oldPath, newPath) => {
    const target = String(newPath);
    if (basename(target) === '1' && target.includes('.history')) {
      await writeFile(target, 'not-a-directory');
      throw errno(
        'EPERM',
        `EPERM: operation not permitted, rename '${String(oldPath)}' -> '${target}'`,
      );
    }
    return original(oldPath, newPath);
  });

  await assert.rejects(
    () =>
      publishProjectFiles({
        workDirectory: dir3,
        sourceDirectory: '/work/file-collision-project',
        stem: 'collision',
        runId: 'run-collision-1',
        revision: 1,
        files: { json: () => '{"ok":true}\n' },
      }),
    { code: 'EPERM' },
  );
});

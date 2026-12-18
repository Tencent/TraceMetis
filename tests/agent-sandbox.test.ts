import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  RESTRICTED_CODE,
  RESTRICTED_EXIT,
  checkEnvironment,
  environmentFailure,
} from '../packages/cli/dist/environment.js';
import { SessionLibrary } from '../packages/cli/dist/library.js';
import { acquireLock, releaseLock } from '../packages/cli/dist/lock.js';
import { guardDeletions } from './delete-guard.ts';

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const canChmod = process.platform !== 'win32' && process.getuid?.() !== 0;
const SAFE_DELETE_HOOK = '__CODEBUDDY_NODE_SAFE_DELETE_SHIM_LOADED__';

async function temporary(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'tracemetis-sandbox-'));
  t.after(async () => {
    await chmod(root, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

function capture() {
  let stderr = '';
  return {
    output: { stdout: () => {}, stderr: (text: string) => void (stderr += text) },
    stderr: () => stderr,
  };
}

/** `count` Claude Code sessions over a few projects. */
async function sessions(root: string, count: number) {
  const claude = join(root, 'claude-projects');
  for (let i = 0; i < count; i++) {
    const project = join(claude, `-work-app-${i % 4}`);
    await mkdir(project, { recursive: true });
    const id = `s${i}`;
    await writeFile(
      join(project, id + '.jsonl'),
      jsonl([
        {
          type: 'user',
          sessionId: id,
          uuid: id + '-1',
          cwd: `/work/app-${i % 4}`,
          timestamp: '2026-01-01T10:00:00.000Z',
          message: { role: 'user', content: [{ type: 'text', text: `Request ${i}` }] },
        },
        {
          type: 'assistant',
          sessionId: id,
          uuid: id + '-2',
          message: { content: [{ type: 'text', text: 'Done.' }] },
        },
      ]),
    );
  }
  return claude;
}

async function library(t: TestContext, workDirectory: string, claude: string) {
  const opened = await SessionLibrary.open({
    workDirectory,
    roots: {
      'claude-code': [claude],
      codex: [],
      cursor: [],
      workbuddy: [],
      antigravity: [],
      pi: [],
    },
    onChange: () => {},
  });
  t.after(() => opened.close());
  await opened.setConsent(true);
  return opened;
}

async function temporaryEntries(directory: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true }))
    if (entry.name.startsWith('.tmp-')) found.push(join(entry.parentPath, entry.name));
  return found;
}

test('a scan of more sessions than a delete guard allows removes nothing and leaves no temporary files', async (t) => {
  const root = await temporary(t);
  const workDirectory = join(root, 'work');
  const claude = await sessions(root, 60);
  const guard = guardDeletions(workDirectory);
  try {
    const progress = await (await library(t, workDirectory, claude)).scanAndWait();
    assert.equal(progress.state, 'done', progress.error);
    assert.equal(progress.converted, 60);
    assert.equal(progress.failed, 0);
  } finally {
    guard.restore();
  }
  assert.deepEqual(guard.refused, []);
  assert.deepEqual(await temporaryEntries(workDirectory), []);
});

test('a work directory that refuses writes fails the scan once and marks no session', async (t) => {
  if (!canChmod) return t.skip('needs file permissions');
  const root = await temporary(t);
  const workDirectory = join(root, 'work');
  const claude = await sessions(root, 3);
  await mkdir(join(workDirectory, 'runs'), { recursive: true });
  await chmod(join(workDirectory, 'runs'), 0o500);
  const sessionLibrary = await library(t, workDirectory, claude);
  const failed = await sessionLibrary.scanAndWait();
  assert.equal(failed.state, 'failed');
  assert.match(failed.error ?? '', /cannot write or clean up its own files/);
  assert.match(failed.error ?? '', /your own terminal/);
  assert.ok(sessionLibrary.list().every((entry) => !entry.error));

  await chmod(join(workDirectory, 'runs'), 0o700);
  const done = await sessionLibrary.scanAndWait();
  assert.equal(done.state, 'done', done.error);
  assert.equal(done.converted, 3);
});

test('sessions an earlier version marked with a guarded deletion are converted again', async (t) => {
  const root = await temporary(t);
  const workDirectory = join(root, 'work');
  const claude = await sessions(root, 2);
  const first = await library(t, workDirectory, claude);
  assert.equal((await first.scanAndWait()).state, 'done');
  await first.close();
  const index = join(workDirectory, 'sessions', 'index.json');
  const saved = JSON.parse(await readFile(index, 'utf8')) as { sessions: { error?: string }[] };
  for (const entry of saved.sessions)
    entry.error =
      '[safe-delete][SAFE_DELETE_BULK_CONFIRM_REQUIRED] {"count":50,"threshold":50,"scope":"turn"}';
  await writeFile(index, JSON.stringify(saved));

  const again = await library(t, workDirectory, claude);
  assert.equal(again.list().filter((entry) => entry.error).length, 2);
  const progress = await again.scanAndWait();
  assert.equal(progress.state, 'done', progress.error);
  assert.equal(progress.converted, 2);
  assert.ok(again.list().every((entry) => !entry.error));
});

test('sessions an earlier version marked with a directory fsync EPERM are converted again', async (t) => {
  const root = await temporary(t);
  const workDirectory = join(root, 'work');
  const claude = await sessions(root, 2);
  const first = await library(t, workDirectory, claude);
  assert.equal((await first.scanAndWait()).state, 'done');
  await first.close();
  const index = join(workDirectory, 'sessions', 'index.json');
  const saved = JSON.parse(await readFile(index, 'utf8')) as { sessions: { error?: string }[] };
  for (const entry of saved.sessions) entry.error = 'EPERM: operation not permitted, fsync';
  await writeFile(index, JSON.stringify(saved));

  const again = await library(t, workDirectory, claude);
  assert.equal(again.list().filter((entry) => entry.error).length, 2);
  const progress = await again.scanAndWait();
  assert.equal(progress.state, 'done', progress.error);
  assert.equal(progress.converted, 2);
  assert.ok(again.list().every((entry) => !entry.error));
});

test('locks are taken over from ended runs and a lock that cannot be removed does not fail the run', async (t) => {
  const root = await temporary(t);
  const lock = join(root, '.running');
  const read = async () => JSON.parse(await readFile(lock, 'utf8')) as { pid: number };

  assert.equal(await acquireLock(lock, { started: 'now' }), true);
  assert.equal(await acquireLock(lock), false, 'this process already holds it');
  await releaseLock(lock);
  assert.equal(await acquireLock(lock), true);
  await releaseLock(lock);

  await writeFile(lock, JSON.stringify({ pid: process.ppid }));
  assert.equal(await acquireLock(lock), false, 'a running process holds it');

  await writeFile(lock, JSON.stringify({ pid: 2 ** 31 - 2 }));
  assert.equal(await acquireLock(lock), true, 'its process has ended');
  assert.equal((await read()).pid, process.pid);
  await releaseLock(lock);

  const { output, stderr } = capture();
  assert.equal(await acquireLock(lock), true);
  const guard = guardDeletions(root);
  try {
    await releaseLock(lock, output);
  } finally {
    guard.restore();
  }
  assert.deepEqual(guard.refused, [lock]);
  assert.match(stderr(), /^Warning: could not remove the lock .*the next run takes it over/);
  assert.doesNotMatch(stderr(), /^TraceMetis: /m, 'not read as the failure of the run');
  assert.equal(await acquireLock(lock), true, 'left by an earlier run of this process');
  await releaseLock(lock);
});

test('failures of the computer are told apart from failures of one log', () => {
  const work = '/home/a/.tracemetis';
  assert.ok(environmentFailure('[safe-delete][SAFE_DELETE_BULK_CONFIRM_REQUIRED] {}', work));
  assert.ok(environmentFailure(`EPERM: operation not permitted, mkdir '${work}/runs/x'`, work));
  assert.ok(environmentFailure('EPERM: operation not permitted, fsync', work));
  assert.ok(environmentFailure('EROFS: read-only file system, fsync', work));
  assert.ok(environmentFailure('ENOSPC: no space left on device, write', work));
  assert.ok(!environmentFailure("EACCES: permission denied, open '/logs/s.jsonl'", work));
  assert.ok(!environmentFailure("EPERM: operation not permitted, open '/logs/fsync'", work));
  assert.ok(!environmentFailure('Unexpected token } in JSON at position 4', work));
});

test('commands refuse to start under a delete guard or with a read-only work directory, and say what to run instead', async (t) => {
  const root = await temporary(t);
  const home = process.env.HOME;
  process.env.HOME = root;
  const hooks = globalThis as Record<string, unknown>;
  t.after(() => {
    delete hooks[SAFE_DELETE_HOOK];
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  });
  const work = join(root, 'my work');
  const env = { LANG: 'en_US.UTF-8', CODEBUDDY_SESSION_ID: 'outer' };

  assert.equal(
    await checkEnvironment(['web', '--work-dir', work], capture().output, env),
    undefined,
  );

  hooks[SAFE_DELETE_HOOK] = true;
  const guarded = capture();
  assert.equal(
    await checkEnvironment(['web', '--work-dir', work, '--open'], guarded.output, env),
    RESTRICTED_EXIT,
  );
  assert.match(guarded.stderr(), new RegExp(`\\[${RESTRICTED_CODE}\\]`));
  assert.match(guarded.stderr(), /delete-protection hook/);
  assert.match(guarded.stderr(), /CodeBuddy \/ WorkBuddy/);
  assert.match(guarded.stderr(), /tracemetis web --work-dir '.*my work' --open/);
  assert.match(guarded.stderr(), /If you are an AI agent: do not try to bypass this check/);
  assert.match(guarded.stderr(), /TRACEMETIS_ALLOW_SAFE_DELETE=1/);

  const chinese = capture();
  await checkEnvironment(['analyze'], chinese.output, { LANG: 'zh_CN.UTF-8' });
  assert.match(chinese.stderr(), /无法在当前环境中运行/);
  assert.match(chinese.stderr(), /如果你是 AI Agent/);

  const allowed = { ...env, TRACEMETIS_ALLOW_SAFE_DELETE: '1' };
  assert.equal(
    await checkEnvironment(['web', '--work-dir', work], capture().output, allowed),
    undefined,
  );
  assert.equal(await checkEnvironment(['web', '--help'], capture().output, env), undefined);
  delete hooks[SAFE_DELETE_HOOK];

  if (!canChmod) return;
  const locked = join(root, 'locked');
  await mkdir(locked, { mode: 0o500 });
  const denied = capture();
  assert.equal(
    await checkEnvironment(['web', `--work-dir=${join(locked, 'work')}`], denied.output, {}),
    RESTRICTED_EXIT,
  );
  assert.match(denied.stderr(), /cannot be written \(EACCES/);
  assert.doesNotMatch(denied.stderr(), /TRACEMETIS_ALLOW_SAFE_DELETE/);
});

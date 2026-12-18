import assert from 'node:assert/strict';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { delimiter, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test, type TestContext } from 'node:test';
import type { DiscoveredTrace } from '@tracemetis/core';
import { claudeCodeSource, codexSource } from '@tracemetis/trajectory';
import type { AgentFormat, SessionEntry } from '@tracemetis/web';
import { SessionLibrary, type ScanScope } from '../packages/cli/dist/library.js';
import { completePath, expandHome } from '../packages/cli/dist/paths.js';
import {
  configView,
  discoverAgentModels,
  discoverModels,
  saveConfigView,
} from '../packages/cli/dist/config-editor.js';
import {
  clearAgentModelCache,
  listOwnModels,
  observeModelCalls,
  reportModelCall,
} from '../packages/cli/dist/health.js';
import { pingAgent } from '../packages/cli/dist/connectivity.js';
import { Workbench } from '../packages/cli/dist/workbench.js';
import { ClaudeAdapter, type AdapterContext } from '@tracemetis/anyagent';
import { AnyAgentModelProvider } from '@tracemetis/model-anyagent';

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

async function temporary(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'tracemetis-workbench-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const claudeRows = (session: string, cwd: string, request: string) => [
  {
    type: 'user',
    sessionId: session,
    uuid: session + '-0',
    cwd,
    timestamp: '2026-01-01T10:00:00.000Z',
    message: { role: 'user', content: '<command-name>/clear</command-name>' },
  },
  {
    type: 'user',
    sessionId: session,
    uuid: session + '-1',
    isMeta: true,
    message: { role: 'user', content: 'Caveat: local command output' },
  },
  {
    type: 'user',
    sessionId: session,
    uuid: session + '-2',
    message: { role: 'user', content: [{ type: 'text', text: request }] },
  },
  {
    type: 'assistant',
    sessionId: session,
    uuid: session + '-3',
    message: { content: [{ type: 'text', text: 'On it.' }] },
  },
];

const codexRows = (id: string, request: string) => [
  {
    type: 'session_meta',
    timestamp: '2026-01-02T09:00:00.000Z',
    payload: {
      id,
      cwd: '/work/codex',
      timestamp: '2026-01-02T09:00:00.000Z',
      source: { subagent: { other: 'review' } },
      parent_thread_id: 'parent-thread',
    },
  },
  {
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      id: id + '-u0',
      content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }],
    },
  },
  {
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      id: id + '-u1',
      content: [{ type: 'input_text', text: request }],
    },
  },
  {
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'assistant',
      id: id + '-a1',
      content: [{ type: 'output_text', text: 'Done.' }],
    },
  },
];

/** Agent homes with one Claude Code and one Codex session, plus files discovery must skip. */
async function homes(root: string, workDirectory: string) {
  const claude = join(root, 'claude-projects'),
    codex = join(root, 'codex-sessions');
  await mkdir(join(claude, '-work-app'), { recursive: true });
  await writeFile(
    join(claude, '-work-app', 'c1.jsonl'),
    jsonl(claudeRows('c1', '/work/app', 'Fix the  login\nbug')),
  );
  // A child-agent log belongs to its parent session's file.
  await writeFile(
    join(claude, '-work-app', 'agent-1.jsonl'),
    jsonl(claudeRows('c1', '/x', 'child')),
  );
  // A labeler that TraceMetis itself ran.
  await mkdir(join(claude, '-tracemetis-agents'), { recursive: true });
  await writeFile(
    join(claude, '-tracemetis-agents', 'l1.jsonl'),
    jsonl(
      claudeRows('l1', join(workDirectory, 'agents', 'claude', 'workspaces', 'labeler-1'), 'Label'),
    ),
  );
  await mkdir(join(codex, '2026', '01', '02'), { recursive: true });
  await writeFile(
    join(codex, '2026', '01', '02', 'rollout-x.jsonl'),
    jsonl(codexRows('x1', 'Add tests for the parser')),
  );
  return { claude, codex };
}

async function list(iterable: AsyncIterable<DiscoveredTrace>) {
  const items: DiscoveredTrace[] = [];
  for await (const item of iterable) items.push(item);
  return items;
}

test('discovery lists each session once with its project, first request and parent', async (t) => {
  const root = await temporary(t);
  const { claude, codex } = await homes(root, join(root, 'work'));
  const signal = new AbortController().signal;
  const claudeTraces = await list(
    claudeCodeSource.discover!({ roots: [pathToFileURL(claude).href] }, { signal }),
  );
  // Discovery lists everything; the library decides which sessions are TraceMetis's own.
  assert.deepEqual(
    claudeTraces.map((trace) => [trace.title, trace.directory]),
    [
      ['Label', join(root, 'work', 'agents', 'claude', 'workspaces', 'labeler-1')],
      ['Fix the login bug', '/work/app'],
    ],
  );
  assert.equal(claudeTraces[1]!.startedAt, '2026-01-01T10:00:00.000Z');
  assert.ok(claudeTraces[1]!.sizeBytes! > 0);
  const codexTraces = await list(
    codexSource.discover!({ roots: [pathToFileURL(codex).href] }, { signal }),
  );
  assert.equal(codexTraces.length, 1);
  assert.equal(codexTraces[0]!.title, 'Add tests for the parser');
  assert.equal(codexTraces[0]!.directory, '/work/codex');
  assert.equal(codexTraces[0]!.parentSession, 'parent-thread');
  // Each source recognizes only its own format.
  assert.deepEqual(
    await list(claudeCodeSource.discover!({ roots: [pathToFileURL(codex).href] }, { signal })),
    [],
  );
});

test('discovery titles sessions by the names their agents keep and keeps the first request', async (t) => {
  const root = await temporary(t);
  const signal = new AbortController().signal;
  const claude = join(root, 'claude-projects', '-work-app');
  await mkdir(claude, { recursive: true });
  const filler = (i: number) => ({
    type: 'assistant',
    sessionId: 'c2',
    uuid: `c2-filler-${i}`,
    message: { content: [{ type: 'text', text: 'x'.repeat(4000) }] },
  });
  // A generated title early on, the user's /rename at the end, a megabyte of work between.
  await writeFile(
    join(claude, 'c2.jsonl'),
    jsonl([
      ...claudeRows('c2', '/work/app', 'Please fix the  login\nbug'),
      { type: 'ai-title', aiTitle: 'Login bug', sessionId: 'c2' },
      ...Array.from({ length: 250 }, (_, i) => filler(i)),
      { type: 'custom-title', customTitle: 'Login fix', sessionId: 'c2' },
      { type: 'ai-title', aiTitle: 'Login bug', sessionId: 'c2' },
    ]),
  );
  await writeFile(
    join(claude, 'c3.jsonl'),
    jsonl([
      ...claudeRows('c3', '/work/app', 'Rename the cache'),
      { type: 'ai-title', aiTitle: 'Cache renaming', sessionId: 'c3' },
    ]),
  );
  const named = await list(
    claudeCodeSource.discover!(
      { roots: [pathToFileURL(join(root, 'claude-projects')).href] },
      {
        signal,
      },
    ),
  );
  assert.deepEqual(
    named.map((trace) => [trace.title, trace.request]),
    [
      ['Login fix', 'Please fix the login bug'],
      ['Cache renaming', 'Rename the cache'],
    ],
  );

  // Codex names threads beside its sessions folder; a later line renames.
  const home = join(root, 'codex-home');
  const day = join(home, 'sessions', '2026', '01', '02');
  await mkdir(day, { recursive: true });
  await writeFile(join(day, 'rollout-n.jsonl'), jsonl(codexRows('n1', 'Add tests for the parser')));
  await writeFile(join(day, 'rollout-m.jsonl'), jsonl(codexRows('m1', 'Unnamed work')));
  await writeFile(
    join(home, 'session_index.jsonl'),
    jsonl([
      { id: 'n1', thread_name: 'Parser tests', updated_at: '2026-01-02T09:01:00Z' },
      { id: 'other', thread_name: 'Elsewhere', updated_at: '2026-01-02T09:02:00Z' },
      { id: 'n1', thread_name: 'Parser test suite', updated_at: '2026-01-02T09:03:00Z' },
    ]),
  );
  const threads = await list(
    codexSource.discover!({ roots: [pathToFileURL(join(home, 'sessions')).href] }, { signal }),
  );
  assert.deepEqual(threads.map((trace) => [trace.title, trace.request]).sort(), [
    ['Parser test suite', 'Add tests for the parser'],
    ['Unnamed work', undefined],
  ]);
});

test('the session library scans only with consent, skips its own agents and converts appends', async (t) => {
  const root = await temporary(t);
  const workDirectory = join(root, 'work');
  const { claude, codex } = await homes(root, workDirectory);
  const cursor = join(root, 'cursor-projects');
  const workbuddy = join(root, 'workbuddy-projects');
  const antigravity = join(root, 'antigravity-brain');
  const pi = join(root, 'pi-sessions');
  const roots = {
    'claude-code': [claude],
    codex: [codex],
    cursor: [cursor],
    workbuddy: [workbuddy],
    antigravity: [antigravity],
    pi: [pi],
  };
  const changes: string[] = [];
  const open = () =>
    SessionLibrary.open({
      workDirectory,
      roots,
      onChange: (change) => changes.push(change),
    });
  const library = await open();
  t.after(() => library.close());
  assert.equal(library.consent.decided, false);
  assert.deepEqual(library.scanRoots, roots, 'the consent request names exactly what a scan reads');
  assert.throws(() => library.scan(), /consent/);
  await library.setConsent(true);
  const progress = await library.scanAndWait();
  assert.equal(progress.state, 'done', progress.error);
  assert.equal(progress.found, 2, 'the labeler session is not listed');
  assert.equal(progress.converted, 2);
  const entries = library.list();
  const app = entries.find((e) => e.format === 'claude-code')!;
  const rollout = entries.find((e) => e.format === 'codex')!;
  assert.equal(app.title, 'Fix the login bug');
  assert.equal(app.conversion?.sessions, 1);
  assert.ok(app.conversion!.actions >= 2);
  assert.equal(app.conversion!.userMessages, 1, 'command and meta rows are not user requests');
  assert.equal(rollout.parentSession, 'parent-thread');
  assert.ok(changes.includes('scan') && changes.includes('sessions'));

  // The index survives a restart; an unchanged log is not converted again.
  await library.close();
  const reopened = await open();
  t.after(() => reopened.close());
  assert.deepEqual(reopened.list(), entries);
  assert.equal(reopened.consent.granted, true);
  const unchanged = await reopened.scanAndWait();
  assert.equal(unchanged.pending, 0);

  await appendFile(
    app.path,
    jsonl([
      {
        type: 'assistant',
        sessionId: 'c1',
        uuid: 'c1-4',
        message: { content: [{ type: 'text', text: 'Fixed.' }] },
      },
    ]),
  );
  const grown = await reopened.scanAndWait();
  assert.equal(grown.pending, 1);
  const updated = reopened.get(app.id)!;
  assert.ok(updated.conversion!.revision > app.conversion!.revision);
  assert.ok(updated.conversion!.events > app.conversion!.events);
});

test('a scan skips the agents of a state directory moved out of the work directory, and forgets those it listed', async (t) => {
  const root = await temporary(t);
  const workDirectory = join(root, 'work');
  const { claude, codex } = await homes(root, workDirectory);
  const workspaces = join(root, 'data', 'tracemetis', 'agents', 'claude', 'workspaces');
  const log = async (cwd: string, session: string, request: string) => {
    const project = join(claude, cwd.replace(/[^A-Za-z0-9]/g, '-'));
    await mkdir(project, { recursive: true });
    await writeFile(join(project, session + '.jsonl'), jsonl(claudeRows(session, cwd, request)));
    return join(project, session + '.jsonl');
  };
  const labeler = await log(join(workspaces, 'labeler-XKqag1'), 'l2', 'Label these actions');
  const namer = await log(join(workspaces, 'namer-7dQ0pZ'), 'n2', 'Name these goals');
  await log(join(root, 'agents', 'claude', 'workspaces', 'website'), 'w1', 'Build the website');
  const open = () =>
    SessionLibrary.open({
      workDirectory,
      roots: { 'claude-code': [claude], codex: [codex] },
      scope: async () => ({ days: 365_000, moreActionsThan: -1, agents: ['claude-code', 'codex'] }),
      onChange() {},
    });

  // Scans before this one listed the labeler; the namer was added by its path.
  const before = await open();
  const listed = await before.import(labeler);
  const added = await before.import(namer);
  await before.close();
  const index = join(workDirectory, 'sessions', 'index.json');
  const saved = JSON.parse(await readFile(index, 'utf8')) as { sessions: SessionEntry[] };
  await writeFile(
    index,
    JSON.stringify({
      ...saved,
      sessions: saved.sessions.map((e) => (e.id === listed.id ? { ...e, origin: 'scan' } : e)),
    }),
  );
  const projects = async () => readdir(join(workDirectory, 'projects'), { recursive: true });
  assert.ok((await projects()).some((p) => p.includes('l2.')));

  const library = await open();
  t.after(() => library.close());
  await library.setConsent(true);
  const scan = await library.scanAndWait();
  assert.equal(scan.state, 'done', scan.error);
  assert.equal(scan.found, 3, 'neither agent is found, the look-alike project is');
  assert.deepEqual(
    library
      .list()
      .map((e) => e.title)
      .sort(),
    ['Add tests for the parser', 'Build the website', 'Fix the login bug', 'Name these goals'],
  );
  assert.equal(library.get(listed.id), undefined);
  assert.equal(library.get(added.id)!.origin, 'import', 'a session added by path stays');
  assert.ok(!(await projects()).some((p) => p.includes('l2.')), 'its conversion goes too');
});

test('a scan converts the recent logs of the chosen agents and lists the sessions with enough actions', async (t) => {
  const root = await temporary(t);
  const workDirectory = join(root, 'work');
  const { claude, codex } = await homes(root, workDirectory);
  const old = join(claude, '-work-app', 'c2.jsonl');
  await writeFile(old, jsonl(claudeRows('c2', '/work/app', 'Last month')));
  const past = new Date(Date.now() - 40 * 86_400_000);
  await utimes(old, past, past);
  await writeFile(
    join(codex, '2026', '01', '02', 'rollout-s.jsonl'),
    jsonl(codexRows('s1', 'Hello').slice(0, 3)),
  );
  let scope = { days: 30, moreActionsThan: 1, agents: ['claude-code', 'codex'] as AgentFormat[] };
  const changes: string[] = [];
  const library = await SessionLibrary.open({
    workDirectory,
    roots: { 'claude-code': [claude], codex: [codex] },
    scope: async () => scope,
    onChange: (change) => changes.push(change),
  });
  t.after(() => library.close());
  await library.setConsent(true);
  assert.equal((await library.scanAndWait()).state, 'done');
  const titles = (entries: readonly SessionEntry[]) => entries.map((e) => e.title).sort();
  assert.deepEqual(
    titles(library.list()),
    ['Add tests for the parser', 'Fix the login bug', 'Hello'],
    'the log older than the range is not read',
  );
  assert.equal(library.list().find((e) => e.title === 'Hello')!.conversion!.actions, 1);
  assert.deepEqual(titles(library.visible()), ['Add tests for the parser', 'Fix the login bug']);
  assert.deepEqual(library.counts, { 'claude-code': 1, codex: 1 });

  scope = { ...scope, moreActionsThan: 0 };
  changes.length = 0;
  await library.rescope();
  assert.equal(library.visible().length, 3);
  assert.deepEqual(changes, ['sessions'], 'the list follows a new threshold at once');

  scope = { days: 60, moreActionsThan: 0, agents: ['codex'] };
  assert.equal((await library.scanAndWait()).found, 2, 'only Codex is read');
  assert.ok(!library.list().some((e) => e.title === 'Last month'));
  scope = { ...scope, agents: ['claude-code'] };
  await library.scanAndWait();
  assert.ok(
    library.list().some((e) => e.title === 'Last month'),
    'a longer range reaches it',
  );
});

test('a scan reads the folders the scope names for an agent instead of its own', async (t) => {
  const root = await temporary(t);
  const workDirectory = join(root, 'work');
  const { claude, codex } = await homes(root, workDirectory);
  const elsewhere = join(root, 'elsewhere');
  await mkdir(join(elsewhere, '-work-other'), { recursive: true });
  await writeFile(
    join(elsewhere, '-work-other', 'c9.jsonl'),
    jsonl(claudeRows('c9', '/work/other', 'Somewhere else')),
  );
  let scope: ScanScope = {
    days: 30,
    moreActionsThan: 0,
    agents: ['claude-code'],
    sources: { 'claude-code': [elsewhere] },
  };
  const changes: string[] = [];
  const library = await SessionLibrary.open({
    workDirectory,
    roots: { 'claude-code': [claude], codex: [codex] },
    scope: async () => scope,
    onChange: (change) => changes.push(change),
  });
  t.after(() => library.close());
  assert.deepEqual(library.scanRoots['claude-code'], [elsewhere]);
  assert.deepEqual(library.defaultScanRoots['claude-code'], [claude]);
  await library.setConsent(true);
  await library.scanAndWait();
  assert.deepEqual(
    library.list().map((e) => e.title),
    ['Somewhere else'],
  );

  changes.length = 0;
  scope = { ...scope, sources: { 'claude-code': ['~/sessions', elsewhere] } };
  await library.rescope();
  assert.deepEqual(changes, ['sources'], 'pages learn that the folders changed');
  assert.deepEqual(library.scanRoots['claude-code'], [join(homedir(), 'sessions'), elsewhere]);
  changes.length = 0;
  await library.rescope();
  assert.deepEqual(changes, [], 'the same folders change nothing');

  scope = { days: 30, moreActionsThan: 0, agents: ['claude-code'] };
  await library.rescope();
  assert.deepEqual(library.scanRoots['claude-code'], [claude]);
  await library.scanAndWait();
  assert.deepEqual(
    library
      .list()
      .map((e) => e.title)
      .sort(),
    ['Fix the login bug', 'Somewhere else'],
    'the agent’s own folder again, and the sessions found before stay',
  );
});

test('the session source of an agent is saved on its own, and its own folders are not written', async (t) => {
  const root = await temporary(t);
  const workDirectory = join(root, 'work');
  const configPath = join(root, 'config.json');
  const { claude, codex } = await homes(root, workDirectory);
  const elsewhere = join(root, 'elsewhere');
  const workbench = await Workbench.open({
    workDirectory,
    configPath,
    version: 'test',
    mode: 'service',
    roots: { 'claude-code': [claude], codex: [codex] },
  });
  t.after(() => workbench.close());
  const events: string[] = [];
  workbench.subscribe((event) => events.push(event.type));
  const file = async () =>
    JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;

  let state = await workbench.setScanSources({
    agent: 'claude-code',
    folders: [elsewhere + '/', claude],
  });
  assert.deepEqual(state.scanRoots['claude-code'], [elsewhere, claude]);
  assert.deepEqual(state.defaultScanRoots['claude-code'], [claude]);
  assert.deepEqual(state.scanRoots.codex, [codex]);
  assert.deepEqual((await file()).scan, { sources: { 'claude-code': [elsewhere + '/', claude] } });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(events.includes('config') && events.includes('state'), events.join());

  const form = { agent: {}, stages: {}, providers: [] };
  const view = await workbench.saveConfig({ ...form, scan: { days: 7 } });
  assert.deepEqual(view.scan, { days: 7, sources: { 'claude-code': [elsewhere + '/', claude] } });
  assert.deepEqual(
    (await workbench.saveConfig({ ...form, scan: {} })).scan.sources,
    view.scan.sources,
    'Settings keep the sources they do not show',
  );

  for (const [folders, message] of [
    [['relative/logs'], /not an absolute path/],
    [[], /one or more folders/],
    [[claude, claude], /twice/],
  ] as const)
    await assert.rejects(
      workbench.setScanSources({ agent: 'claude-code', folders }),
      message,
      folders.join(),
    );
  await assert.rejects(
    workbench.setScanSources({ agent: 'vim' as AgentFormat, folders: [claude] }),
    /Unknown agent/,
  );

  state = await workbench.setScanSources({ agent: 'claude-code', folders: [claude + '/'] });
  assert.deepEqual(state.scanRoots['claude-code'], [claude]);
  assert.equal((await file()).scan, undefined, 'the agent’s own folders follow it');
  await workbench.setScanSources({ agent: 'codex', folders: [elsewhere] });
  state = await workbench.setScanSources({ agent: 'codex' });
  assert.deepEqual(state.scanRoots.codex, [codex], 'restored');
  assert.deepEqual(await file(), {});
});

test('the theme and the interface language the header picks are saved in the configuration file', async (t) => {
  const root = await temporary(t);
  const workDirectory = join(root, 'work');
  const configPath = join(root, 'config.json');
  const { claude, codex } = await homes(root, workDirectory);
  const workbench = await Workbench.open({
    workDirectory,
    configPath,
    version: 'test',
    mode: 'service',
    roots: { 'claude-code': [claude], codex: [codex] },
  });
  t.after(() => workbench.close());
  const file = async () =>
    JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;

  let state = await workbench.state();
  assert.equal(state.theme, 'auto');
  assert.equal(state.uiLanguage, undefined, 'the browser decides');
  state = await workbench.setUiLanguage('zh');
  assert.equal(state.uiLanguage, 'zh');
  state = await workbench.setTheme('dark');
  assert.equal(state.theme, 'dark');
  assert.deepEqual(await file(), { theme: 'dark', uiLanguage: 'zh' });
  await workbench.setUiLanguage('en');
  state = await workbench.setTheme('auto');
  assert.deepEqual(await file(), { uiLanguage: 'en' }, 'auto is the default and is not written');
  assert.deepEqual([state.theme, state.uiLanguage], ['auto', 'en']);
  await assert.rejects(workbench.setUiLanguage('fr' as 'en'), /uiLanguage must be en or zh/);
});

test('a clean-up removes the conversions of old sessions and keeps what others still use', async (t) => {
  const root = await temporary(t);
  const workDirectory = join(root, 'work');
  const library = await SessionLibrary.open({ workDirectory, onChange() {} });
  t.after(() => library.close());
  const oldLog = join(root, 'old.jsonl');
  const newLog = join(root, 'new.jsonl');
  await writeFile(oldLog, jsonl(codexRows('old', 'Old task')));
  await writeFile(newLog, jsonl(codexRows('new', 'New task')));
  const past = new Date(Date.now() - 40 * 86_400_000);
  await utimes(oldLog, past, past);
  const old = await library.import(oldLog);
  const fresh = await library.import(newLog);
  // Pieces written in the last hour may belong to a conversion still running; these are older.
  const artifacts = join(workDirectory, 'artifacts');
  for (const name of await readdir(artifacts)) await utimes(join(artifacts, name), past, past);
  const pieces = (await readdir(artifacts)).length;
  const runs = (await readdir(join(workDirectory, 'runs'))).length;

  const before = Date.now() - 30 * 86_400_000;
  const preview = await library.cleanUp({ before, cache: true, mirrors: false, dryRun: true });
  assert.equal(preview.sessions, 1);
  assert.ok(preview.cacheBytes > 0);
  assert.equal((await readdir(artifacts)).length, pieces, 'a dry run removes nothing');
  const done = await library.cleanUp({ before, cache: true, mirrors: false });
  assert.deepEqual(done, preview);
  assert.equal((await readdir(join(workDirectory, 'runs'))).length, runs - 1);
  assert.ok((await readdir(artifacts)).length < pieces);
  const projects = await readdir(join(workDirectory, 'projects'), { recursive: true });
  assert.ok(!projects.some((p) => p.includes('old.')), 'its project files go too');

  assert.equal((await library.trajectory(fresh.id)).actions.length, fresh.conversion!.actions);
  assert.deepEqual(library.get(old.id)!.conversion, old.conversion, 'the list keeps its summary');
  assert.equal((await library.trajectory(old.id)).actions.length, old.conversion!.actions);
});

test('importing one log detects its format and rejects files that are not agent logs', async (t) => {
  const root = await temporary(t);
  const library = await SessionLibrary.open({
    workDirectory: join(root, 'work'),
    onChange() {},
  });
  t.after(() => library.close());
  const file = join(root, 'elsewhere.jsonl');
  await writeFile(file, jsonl(codexRows('solo', 'Refactor the cache')));
  const entry = await library.import(file);
  assert.equal(entry.format, 'codex');
  assert.equal(entry.origin, 'import');
  assert.equal(entry.title, 'Refactor the cache');
  assert.ok(entry.conversion && !entry.error);
  assert.deepEqual(
    library.list().map((e) => e.id),
    [entry.id],
    'importing scans nothing else',
  );
  assert.deepEqual(library.counts, { codex: 1 });
  await assert.rejects(library.import(file, 'claude-code'), /not a Claude Code session log/);
  await assert.rejects(library.import(file, 'cursor'), /not a Cursor session log/);
  const notes = join(root, 'notes.jsonl');
  await writeFile(notes, '{"hello":"world"}\n');
  await assert.rejects(
    library.import(notes),
    /not a Claude Code, Codex, Cursor, WorkBuddy, Antigravity or Pi session log/,
  );
  await assert.rejects(library.import(join(root, 'missing.jsonl')), /No such file/);
});

test('a typed path completes with folders, then session logs newest first', async (t) => {
  const home = await temporary(t);
  const projects = join(home, '.claude', 'projects');
  await mkdir(join(projects, 'app', 'sub'), { recursive: true });
  await mkdir(join(projects, 'api'));
  await mkdir(join(projects, 'App Two'));
  await mkdir(join(projects, '.hidden'));
  await writeFile(join(projects, 'notes.txt'), 'x');
  const older = join(projects, 'a-old.jsonl');
  const newer = join(projects, 'a-new.jsonl');
  await writeFile(older, '{}\n');
  await writeFile(newer, '{}\n');
  await utimes(older, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
  await utimes(newer, new Date('2026-02-01T00:00:00Z'), new Date('2026-02-01T00:00:00Z'));

  const all = await completePath('~/.claude/projects/', home);
  assert.equal(all.base, '~/.claude/projects/');
  assert.deepEqual(
    all.entries.map((e) => e.name),
    ['.hidden', 'api', 'app', 'App Two', 'a-new.jsonl', 'a-old.jsonl'],
    'folders by name, hidden ones included, then logs newest first; other files are left out',
  );
  assert.equal(all.entries[4]!.modified, '2026-02-01T00:00:00.000Z');
  assert.equal(all.more, false);
  assert.deepEqual(
    (await completePath('~/.claude/projects/AP', home)).entries.map((e) => e.name),
    ['api', 'app', 'App Two'],
    'the typed start matches regardless of case',
  );
  assert.deepEqual(
    (await completePath('~/.claude/projects/.', home)).entries.map((e) => e.name),
    ['.hidden'],
  );
  assert.deepEqual((await completePath(projects + '/app/', home)).entries, [
    { name: 'sub', directory: true },
  ]);
  assert.deepEqual((await completePath('~/.cl', home)).entries, [
    { name: '.claude', directory: true },
  ]);
  assert.equal((await completePath('', home)).base, '~/', 'nothing typed lists the home folder');
  assert.deepEqual((await completePath('~/missing/', home)).entries, []);
  assert.equal(expandHome('~/a/b', home), join(home, 'a', 'b'));
  assert.equal(expandHome('~', home), home);
  assert.equal(expandHome('/x/~/y', home), '/x/~/y');
});

test('a session reads its converted actions and converts the log again once it has grown', async (t) => {
  const root = await temporary(t);
  const changes: string[] = [];
  const library = await SessionLibrary.open({
    workDirectory: join(root, 'work'),
    onChange: (change) => changes.push(change),
  });
  t.after(() => library.close());
  const file = join(root, 'rollout.jsonl');
  await writeFile(file, jsonl(codexRows('read', 'Refactor the cache')));
  const entry = await library.import(file);
  const first = await library.trajectory(entry.id);
  assert.equal(first.actions.length, entry.conversion!.actions);
  assert.equal(first.actions[0]!.kind, 'user');
  assert.equal(first.actions[0]!.description, 'Refactor the cache');
  const firstEvents = new Set(first.actions.flatMap((a) => a.eventIds));
  assert.ok(first.events.some((e) => firstEvents.has(e.id)));
  changes.length = 0;
  assert.equal((await library.trajectory(entry.id)).actions, first.actions, 'kept in memory');
  assert.equal(changes.length, 0, 'an unchanged log is not converted into a new entry');

  await appendFile(
    file,
    jsonl([
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          id: 'read-u2',
          content: [{ type: 'input_text', text: 'Now add tests' }],
        },
      },
    ]),
  );
  const grown = await library.trajectory(entry.id);
  assert.equal(grown.actions.at(-1)!.description, 'Now add tests');
  assert.equal(grown.entry.conversion!.actions, grown.actions.length);
  assert.ok(grown.entry.conversion!.revision > entry.conversion!.revision);
  assert.equal(library.get(entry.id)!.conversion!.actions, grown.actions.length);
  assert.ok(changes.includes('sessions'), 'the list learns the new count');
  await assert.rejects(library.trajectory('nope'), /Unknown session/);
  await rm(file);
  await assert.rejects(library.trajectory(entry.id), /session log is gone/);
});

test('the configuration editor never returns stored keys and keeps them across edits', async (t) => {
  const root = await temporary(t);
  const path = join(root, 'config.json');
  const empty = await configView(path);
  assert.equal(empty.exists, false);
  assert.ok(empty.options.agents.some((o) => o.id === 'claude'));
  assert.deepEqual(
    empty.options.stages.map((o) => o.id),
    ['label', 'organize', 'name', 'present'],
  );
  const secret = 'sk-fixture-secret-0123456789';
  // The form leaves budgets alone.
  await writeFile(path, '{"budgets":{"presentation":{"maxInputTokens":9000000}}}');
  let view = await saveConfigView(path, {
    agent: { client: 'claude', provider: 'team', model: 'claude-x', effort: 'high' },
    stages: { name: { model: 'haiku' } },
    providers: [
      {
        name: 'team',
        protocol: 'anthropic-compatible',
        baseURL: 'https://llm.example/v1',
        apiKey: { kind: 'value', value: secret },
      },
      { name: 'other', apiKey: { kind: 'env', name: 'TRACEMETIS_TEST_UNSET_KEY' } },
    ],
  });
  assert.ok(!JSON.stringify(view).includes(secret));
  assert.deepEqual(view.providers[0]!.apiKey, { kind: 'stored', hint: '…6789' });
  assert.deepEqual(view.providers[1]!.apiKey, {
    kind: 'env',
    name: 'TRACEMETIS_TEST_UNSET_KEY',
    present: false,
  });
  assert.deepEqual(view.stages, { name: { model: 'haiku' } });
  assert.ok(view.issues.some((i) => i.field === 'providers.other.apiKey'));
  const file = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(file.providers.team.apiKey, secret);
  assert.deepEqual(file.agent, {
    client: 'claude',
    provider: 'team',
    model: 'claude-x',
    effort: 'high',
  });

  // Renaming keeps the stored key; Codex on an Anthropic provider is flagged.
  view = await saveConfigView(path, {
    agent: { client: 'codex', provider: 'renamed', model: 'claude-x' },
    stages: {},
    providers: [
      {
        name: 'renamed',
        previousName: 'team',
        protocol: 'anthropic-compatible',
        baseURL: 'https://llm.example/v1',
        apiKey: { kind: 'keep' },
      },
    ],
  });
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.providers.renamed.apiKey, secret);
  assert.equal(saved.providers.team, undefined);
  assert.equal(saved.stages, undefined, 'cleared sections are removed');
  assert.deepEqual(saved.budgets, { presentation: { maxInputTokens: 9_000_000 } });
  assert.ok(
    view.issues.some((i) => /compatible/.test(i.message)),
    JSON.stringify(view.issues),
  );

  const before = await readFile(path, 'utf8');
  await assert.rejects(
    saveConfigView(path, {
      agent: {},
      stages: {},
      providers: [{ name: 'bad', baseURL: 'ftp://x', apiKey: { kind: 'none' } }],
    }),
    /baseURL/,
  );
  await assert.rejects(
    saveConfigView(path, {
      agent: {},
      stages: { name: { provider: 'ghost', model: 'x' } },
      providers: [],
    }),
    /not one of the providers/,
  );
  await assert.rejects(
    saveConfigView(path, { agent: { effort: 'extreme' }, stages: {}, providers: [] }),
    /effort/,
  );
  assert.equal(await readFile(path, 'utf8'), before, 'a rejected edit leaves the file unchanged');
});

test('the configuration editor shows, replaces and clears budgets and the detail-card default, and keeps the theme and interface language', async (t) => {
  const path = join(await temporary(t), 'config.json');
  await writeFile(
    path,
    '{"theme":"dark","uiLanguage":"zh","budgets":{"presentation":{"maxInputTokens":9000000}},"concurrency":{"scan":12}}',
  );
  const form = { agent: {}, stages: {}, providers: [] };
  let view = await configView(path);
  assert.deepEqual(view.budgets, { presentation: { maxInputTokens: 9_000_000 } });
  assert.equal(view.options.budgets.goals?.maxRepairRounds, undefined);
  assert.equal(view.options.budgets.presentation?.maxRepairRounds, 1);
  assert.equal(view.options.budgets.presentation?.maxCallOutputTokens, 8000);
  assert.equal(view.options.budgets.presentation?.retryOutputTokens, 8000);
  assert.deepEqual(view.options.outputTokenRange, { min: 100, max: 32000 });
  assert.deepEqual(view.concurrency, { scan: 12 });
  assert.deepEqual(view.options.concurrency.defaults, { scan: 8, analyses: 2, details: 2 });

  view = await saveConfigView(path, {
    ...form,
    details: 'all',
    budgets: {
      goals: { maxOutputTokens: 800_000 },
      presentation: { maxRepairRounds: 0, maxCallOutputTokens: 16_000, retryOutputTokens: 24_000 },
    },
  });
  assert.deepEqual(view.budgets, {
    goals: { maxOutputTokens: 800_000 },
    presentation: { maxRepairRounds: 0, maxCallOutputTokens: 16_000, retryOutputTokens: 24_000 },
  });
  assert.equal(view.details, 'all');
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).budgets, view.budgets);
  assert.deepEqual(view.concurrency, { scan: 12 }, 'a form without the numbers keeps them');
  await assert.rejects(
    saveConfigView(path, { ...form, details: 'some' as 'none' }),
    /details must be all or none/,
  );

  const before = await readFile(path, 'utf8');
  for (const budgets of [
    { goals: { maxRepairRounds: 2 } },
    { goals: { maxModelCalls: 0 } },
    { goals: { maxCallOutputTokens: 16_000 } },
    { presentation: { maxCallOutputTokens: 50 } },
    { presentation: { retryOutputTokens: 40_000 } },
    { presentation: { maxCallOutputTokens: 16_000, retryOutputTokens: 12_000 } },
    { present: { maxModelCalls: 5 } },
  ])
    await assert.rejects(saveConfigView(path, { ...form, budgets }), /budget/i);
  for (const concurrency of [
    { analyses: 0 },
    { scan: 33 },
    { details: 9 },
    { threads: 2 } as Record<string, number>,
  ])
    await assert.rejects(saveConfigView(path, { ...form, concurrency }), /concurrency/);
  assert.equal(await readFile(path, 'utf8'), before);

  view = await saveConfigView(path, { ...form, concurrency: { analyses: 3, details: 4 } });
  assert.deepEqual(view.concurrency, { analyses: 3, details: 4 });
  view = await saveConfigView(path, { ...form, scan: { days: 14, agents: ['codex'] } });
  assert.deepEqual(view.scan, { days: 14, agents: ['codex'] });
  view = await saveConfigView(path, form);
  assert.deepEqual(view.scan, { days: 14, agents: ['codex'] }, 'a form without it keeps it');
  await assert.rejects(saveConfigView(path, { ...form, scan: { days: 0 } }), /scan\.days/);
  view = await saveConfigView(path, { ...form, budgets: {}, concurrency: {}, scan: {} });
  assert.deepEqual(view.budgets, {});
  assert.deepEqual(view.concurrency, {});
  assert.deepEqual(view.scan, {});
  assert.equal(view.details, undefined, 'the form replaces every setting it shows');
  assert.equal(JSON.parse(await readFile(path, 'utf8')).budgets, undefined);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).theme, 'dark', 'the header sets it');
  assert.equal(JSON.parse(await readFile(path, 'utf8')).uiLanguage, 'zh', 'the header sets it');
});

test('model discovery asks the provider with its protocol and never echoes the key', async (t) => {
  const root = await temporary(t);
  const path = join(root, 'config.json');
  const secret = 'sk-discovery-secret-0123456789';
  const seen: { url: string; headers: Record<string, string | string[] | undefined> }[] = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url!, headers: req.headers });
    if (req.url === '/v1/models' || req.url === '/v1/models?limit=1000') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'model-b' }, { id: 'model-a' }, { id: 'model-a' }] }));
    } else {
      res.statusCode = req.url?.startsWith('/locked') ? 401 : 404;
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const openai = await discoverModels(path, {
    provider: {
      name: 'p',
      protocol: 'openai-compatible',
      baseURL: base,
      apiKey: { kind: 'value', value: secret },
    },
  });
  assert.deepEqual(openai.models, ['model-a', 'model-b']);
  assert.equal(seen.at(-1)!.headers.authorization, `Bearer ${secret}`);

  await saveConfigView(path, {
    agent: {},
    stages: {},
    providers: [
      {
        name: 'claude-gw',
        protocol: 'anthropic-compatible',
        baseURL: base,
        apiKey: { kind: 'value', value: secret },
      },
    ],
  });
  const anthropic = await discoverModels(path, {
    provider: {
      name: 'claude-gw',
      protocol: 'anthropic-compatible',
      baseURL: base,
      apiKey: { kind: 'keep' },
    },
  });
  assert.deepEqual(anthropic.models, ['model-a', 'model-b']);
  assert.equal(seen.at(-1)!.url, '/v1/models?limit=1000');
  assert.equal(seen.at(-1)!.headers['x-api-key'], secret);
  assert.equal(seen.at(-1)!.headers.authorization, undefined);

  const failure = await discoverModels(path, {
    provider: { name: 'p', baseURL: base + '/locked/v1', apiKey: { kind: 'value', value: secret } },
  }).then(
    () => undefined,
    (e: Error) => e.message,
  );
  assert.match(failure!, /rejected the API key \(HTTP 401\).*Type the model name/);
  assert.ok(!failure!.includes(secret));
});

test('an agent lists the models of its own login, and a failure says what went wrong', async () => {
  const asked: string[] = [];
  const listed = await discoverAgentModels({ client: 'codex' }, async (client, signal) => {
    asked.push(client);
    assert.equal(signal.aborted, false);
    return [{ id: 'gpt-a', name: 'GPT A', isDefault: true }];
  });
  assert.deepEqual(listed, { models: [{ id: 'gpt-a', name: 'GPT A', isDefault: true }] });
  assert.deepEqual(asked, ['codex']);

  const failure = (error: unknown, client = 'claude') =>
    discoverAgentModels({ client }, async () => {
      throw error;
    }).then(
      () => '',
      (e: Error) => e.message,
    );
  const coded = (code: string, message: string) => Object.assign(new Error(message), { code });
  assert.match(
    await failure(new DOMException('timed out', 'TimeoutError')),
    /^Claude did not answer within 30 seconds\. Type the model name instead\.$/,
  );
  assert.match(await failure(coded('ENOENT', 'spawn codex ENOENT'), 'codex'), /^The codex command/);
  assert.match(
    await failure(
      coded('AUTHENTICATION_REQUIRED', 'Not signed in to Cursor; run npx agent-sdk login.'),
      'cursor',
    ),
    /^Not signed in to Cursor; run npx agent-sdk login\. Type the model name instead\.$/,
  );
  assert.match(
    await failure(new Error('Backend exited (1).\nstack line')),
    /^Claude could not list its models: Backend exited \(1\)\. Type/,
  );
  assert.match(
    await discoverAgentModels({ client: 'pi' }, async () => []).then(
      () => '',
      (e: Error) => e.message,
    ),
    /^Pi listed no models for your login/,
  );
  await assert.rejects(
    discoverAgentModels({ client: 'gemini' }, async () => []),
    /Unknown agent/,
  );
});

test('start dialog choices become analysis flags, are validated and are remembered', async (t) => {
  const root = await temporary(t);
  const configPath = join(root, 'config.json');
  await writeFile(
    configPath,
    JSON.stringify({
      prefill: 'settings',
      agent: { client: 'claude' },
      providers: { gw: { protocol: 'litellm', baseURL: 'https://gw.example', apiKey: 'k' } },
    }),
  );
  const file = join(root, 'log.jsonl');
  await writeFile(file, jsonl(claudeRows('dialog', '/work/dialog', 'Explain the cache')));
  const calls: string[][] = [];
  const workbench = await Workbench.open({
    workDirectory: join(root, 'work'),
    configPath,
    version: 'test',
    mode: 'service',
    runAnalysis: async (args) => {
      calls.push([...args]);
      return 1;
    },
  });
  t.after(() => workbench.close());
  const entry = await workbench.importSession(file);
  const before = await workbench.config();
  assert.equal(before.prefill, 'settings');
  assert.equal(before.lastUsed, undefined);
  assert.equal(before.lastLanguage, undefined);

  await assert.rejects(
    workbench.startAnalyses({
      sessions: [entry.id],
      agents: { agent: { provider: 'missing', model: 'x' }, stages: {} },
    }),
    /“missing” is not defined/,
  );
  await assert.rejects(
    workbench.startAnalyses({
      sessions: [entry.id],
      agents: { agent: {}, stages: { name: { provider: 'gw' } } },
    }),
    /needs a model name/,
  );
  await assert.rejects(
    workbench.startAnalyses({
      sessions: [entry.id],
      agents: { agent: { client: 'nobody' }, stages: {} },
    }),
    /Unsupported agent/,
  );
  await assert.rejects(
    workbench.startAnalyses({ sessions: [entry.id], language: 'fr' as 'en' }),
    /language must be en or zh/,
  );
  assert.equal(calls.length, 0);

  const agents = {
    agent: { client: 'codex', model: 'opus' },
    stages: {
      name: { provider: 'gw', model: 'fast-x', effort: 'low' },
      present: { client: 'claude' },
    },
  };
  const [started] = await workbench.startAnalyses({
    sessions: [entry.id],
    agents,
    language: 'zh',
  });
  assert.equal(started!.language, 'zh');
  const deadline = Date.now() + 10_000;
  while (!calls.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  const args = calls[0]!;
  const flag = (name: string) => args[args.indexOf(name) + 1];
  assert.equal(flag('--agent'), 'codex');
  assert.equal(flag('--model'), 'opus');
  assert.ok(!args.includes('--provider'));
  assert.equal(flag('--name-provider'), 'gw');
  assert.equal(flag('--name-model'), 'fast-x');
  assert.equal(flag('--name-effort'), 'low');
  assert.equal(flag('--present-agent'), 'claude');
  assert.ok(!args.includes('--label-agent'), 'stages without a choice follow the default');
  assert.equal(flag('--language'), 'zh');
  assert.ok(args.includes('--no-details'), 'cards are not written unless Settings say otherwise');
  assert.deepEqual((await workbench.config()).lastUsed, agents);
  assert.equal((await workbench.config()).lastLanguage, 'zh');

  // A run that failed before writing anything starts again with the same choices.
  while (
    (await workbench.analyses()).find((a) => a.id === started!.id)!.managed &&
    Date.now() < deadline
  )
    await new Promise((r) => setTimeout(r, 20));
  await workbench.control(started!.id, 'resume');
  while (calls.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls[1], args);

  // Without a choice, an analysis is written in the saved language, else in English.
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const languageOf = async () => {
    while ((await workbench.analyses()).some((a) => a.managed) && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 20));
    const count = calls.length;
    const [next] = await workbench.startAnalyses({ sessions: [entry.id] });
    while (calls.length === count && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 20));
    const last = calls.at(-1)!;
    return [next!.language, last[last.indexOf('--language') + 1]];
  };
  assert.deepEqual(await languageOf(), ['en', 'en']);
  await writeFile(configPath, JSON.stringify({ ...config, uiLanguage: 'zh' }));
  assert.deepEqual(await languageOf(), ['zh', 'zh']);
  await writeFile(configPath, JSON.stringify({ ...config, language: 'zh' }));
  assert.equal((await workbench.config()).language, 'zh');
  assert.deepEqual(await languageOf(), ['zh', 'zh']);

  // The dialog's detail-card choice, else the saved default, is passed on.
  const detailsOf = async (details?: boolean) => {
    while ((await workbench.analyses()).some((a) => a.managed) && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 20));
    const count = calls.length;
    await workbench.startAnalyses({
      sessions: [entry.id],
      ...(details === undefined ? {} : { details }),
    });
    while (calls.length === count && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 20));
    const last = calls.at(-1)!;
    return last.includes('--no-details') ? 'none' : last[last.indexOf('--details') + 1];
  };
  assert.equal(await detailsOf(true), 'all');
  await writeFile(configPath, JSON.stringify({ ...config, details: 'all' }));
  assert.equal((await workbench.config()).details, 'all');
  assert.equal(await detailsOf(), 'all');
  assert.equal(await detailsOf(false), 'none');
  await assert.rejects(
    workbench.startAnalyses({ sessions: [entry.id], details: 'yes' as unknown as boolean }),
    /details must be a boolean/,
  );
});

test('complete analyses run as many at once as Settings or their start allow', async (t) => {
  const root = await temporary(t);
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({ concurrency: { analyses: 1 } }));
  let running = 0;
  let most = 0;
  const waiting: (() => void)[] = [];
  const workbench = await Workbench.open({
    workDirectory: join(root, 'work'),
    configPath,
    version: 'test',
    mode: 'service',
    runAnalysis: (_args, _output, { signal }) =>
      new Promise<number>((resolve) => {
        running++;
        most = Math.max(most, running);
        let ended = false;
        const end = () => {
          if (ended) return;
          ended = true;
          running--;
          resolve(1);
        };
        waiting.push(end);
        signal.addEventListener('abort', end, { once: true });
      }),
  });
  t.after(() => workbench.close());
  const until = async (ok: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 10_000;
    while (!(await ok())) {
      if (Date.now() > deadline) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const settle = () =>
    until(async () => {
      for (const end of waiting.splice(0)) end();
      return !(await workbench.analyses()).some((a) => a.managed);
    });
  const form = { agent: {}, stages: {}, providers: [] };
  const sessions: string[] = [];
  for (const name of ['one', 'two', 'three']) {
    const file = join(root, name + '.jsonl');
    await writeFile(file, jsonl(claudeRows(name, '/work/' + name, 'Explain ' + name)));
    sessions.push((await workbench.importSession(file)).id);
  }

  await workbench.startAnalyses({ sessions });
  await until(() => running === 1);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(running, 1, 'Settings allow one at a time');
  waiting.shift()!();
  await until(() => running === 1 && waiting.length === 1);
  await workbench.saveConfig({ ...form, concurrency: { analyses: 3 } });
  await until(() => running === 2);
  assert.equal(most, 2, 'a raised number starts the queued analysis at once');
  await settle();

  await workbench.saveConfig({ ...form, concurrency: { analyses: 1 } });
  for (const concurrency of [0, 9, 1.5])
    await assert.rejects(
      workbench.startAnalyses({ sessions, concurrency }),
      /concurrency must be a whole number from 1 to 8/,
    );
  await workbench.startAnalyses({ sessions, concurrency: 3 });
  await until(() => running === 3);
  await settle();
});

test('logins and providers are checked once at start, then follow model calls until rechecked', async (t) => {
  const root = await temporary(t);
  const configPath = join(root, 'config.json');
  await writeFile(
    configPath,
    JSON.stringify({
      providers: { gw: { protocol: 'litellm', baseURL: 'https://gw.example', apiKey: 'k' } },
    }),
  );
  const probed: string[] = [];
  let reachable = true;
  const workbench = await Workbench.open({
    workDirectory: join(root, 'work'),
    configPath,
    version: 'test',
    mode: 'service',
    health: {
      async agent(client) {
        probed.push(client);
        return client === 'claude'
          ? { state: 'ok', detail: 'Logged in (Claude account)' }
          : { state: 'down', detail: 'Not logged in; run codex login' };
      },
      async provider(provider) {
        probed.push(provider.baseURL!);
        return reachable
          ? { state: 'ok', detail: 'Reachable; lists 3 models' }
          : { state: 'down', detail: 'Could not reach ' + provider.baseURL };
      },
    },
  });
  t.after(() => workbench.close());
  const states = async () =>
    Object.fromEntries((await workbench.state()).health.map((e) => [e.kind + ':' + e.id, e.state]));
  const deadline = Date.now() + 5_000;
  while (probed.length < 7 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(await states(), {
    'agent:claude': 'ok',
    'agent:codex': 'down',
    'agent:pi': 'down',
    'agent:cursor': 'down',
    'agent:codebuddy': 'down',
    'agent:antigravity': 'down',
    'provider:gw': 'ok',
  });
  await workbench.state();
  assert.equal(probed.length, 7, 'reading the state never checks again');

  reportModelCall({ client: 'claude', provider: 'gw', status: 'failed', failure: 'unavailable' });
  const gw = (await workbench.state()).health.find((e) => e.id === 'gw')!;
  assert.deepEqual([gw.state, gw.source], ['down', 'call']);
  reportModelCall({ client: 'claude', provider: 'gw', status: 'failed', failure: 'usage' });
  assert.equal((await states())['provider:gw'], 'down', 'other failures say nothing');
  reportModelCall({ client: 'claude', provider: 'gw', status: 'completed' });
  assert.equal((await states())['provider:gw'], 'ok');
  reportModelCall({ client: 'codex', status: 'completed' });
  assert.equal((await states())['agent:codex'], 'ok');
  reportModelCall({ client: 'pi', status: 'completed' });
  assert.equal((await states())['agent:pi'], 'ok');
  reportModelCall({ client: 'claude', status: 'failed', failure: 'authentication-required' });
  assert.equal((await states())['agent:claude'], 'down');
  reportModelCall({ client: 'cursor', status: 'completed' });
  assert.equal((await states())['agent:cursor'], 'ok');
  reportModelCall({ client: 'codebuddy', status: 'completed' });
  assert.equal((await states())['agent:codebuddy'], 'ok');
  reportModelCall({ client: 'antigravity', status: 'completed' });
  assert.equal((await states())['agent:antigravity'], 'ok');
  assert.equal(probed.length, 7, 'model calls never cause checks');

  reachable = false;
  const rechecked = await workbench.checkHealth({ kind: 'provider', id: 'gw' });
  assert.equal(rechecked.find((e) => e.id === 'gw')!.state, 'down');
  assert.deepEqual(probed.slice(7), ['https://gw.example']);
  await assert.rejects(workbench.checkHealth({ kind: 'provider', id: 'nope' }), /Unknown provider/);

  // Saving checks the providers that changed, and drops removed ones.
  reachable = true;
  await workbench.saveConfig({
    agent: {},
    stages: {},
    providers: [
      { name: 'gw', protocol: 'litellm', baseURL: 'https://gw.example', apiKey: { kind: 'keep' } },
      { name: 'new', baseURL: 'https://new.example', apiKey: { kind: 'value', value: 'k2' } },
    ],
  });
  while (probed.length < 9 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(probed.slice(8), ['https://new.example']);
  assert.equal((await states())['provider:new'], 'ok');
  await workbench.saveConfig({
    agent: {},
    stages: {},
    providers: [{ name: 'new', baseURL: 'https://new.example', apiKey: { kind: 'keep' } }],
  });
  assert.equal((await states())['provider:gw'], undefined);
  assert.equal(probed.length, 9);
});

test('a missing agent offers its install command, and installing it checks it again', async (t) => {
  const root = await temporary(t);
  let installed = false;
  let failing = true;
  const runs: string[] = [];
  const workbench = await Workbench.open({
    workDirectory: join(root, 'work'),
    configPath: join(root, 'config.json'),
    version: 'test',
    mode: 'service',
    health: {
      async agent(client) {
        return client === 'codex' && !installed
          ? { state: 'missing', detail: 'The codex command is not installed' }
          : { state: 'ok', detail: 'Logged in' };
      },
      async provider() {
        return { state: 'ok', detail: 'Reachable' };
      },
      installCommand: (client) => (client === 'codex' ? 'npm install -g @openai/codex' : undefined),
      async install(client) {
        runs.push(client);
        if (failing) throw new Error('npm install -g @openai/codex failed: EACCES');
        installed = true;
      },
    },
  });
  t.after(() => workbench.close());
  const codex = async () =>
    (await workbench.checkHealth({ kind: 'agent', id: 'codex' })).find((e) => e.id === 'codex')!;
  const before = await codex();
  assert.deepEqual([before.state, before.install], ['missing', 'npm install -g @openai/codex']);
  assert.equal((await workbench.state()).health.find((e) => e.id === 'claude')!.install, undefined);

  await assert.rejects(workbench.installAgent('codex'), /EACCES/);
  const failed = (await workbench.state()).health.find((e) => e.id === 'codex')!;
  assert.deepEqual(
    [failed.state, failed.detail, failed.failed],
    ['missing', 'npm install -g @openai/codex failed: EACCES', 'install'],
  );

  failing = false;
  const after = (await workbench.installAgent('codex')).find((e) => e.id === 'codex')!;
  assert.deepEqual([after.state, after.install, after.failed], ['ok', undefined, undefined]);
  assert.deepEqual(runs, ['codex', 'codex']);
  await assert.rejects(workbench.installAgent('cursor'), /cannot install cursor/);
  await assert.rejects(workbench.installAgent('nope'), /Unknown agent/);
});

test('an install in the background answers at once, then reports how it ended in health events', async (t) => {
  const root = await temporary(t);
  let finish: ((error?: Error) => void) | undefined;
  const workbench = await Workbench.open({
    workDirectory: join(root, 'work'),
    configPath: join(root, 'config.json'),
    version: 'test',
    mode: 'service',
    health: {
      async agent(client) {
        return client === 'codex'
          ? { state: 'missing', detail: 'The codex command is not installed' }
          : { state: 'ok', detail: 'Logged in' };
      },
      async provider() {
        return { state: 'ok', detail: 'Reachable' };
      },
      installCommand: (client) => (client === 'codex' ? 'npm install -g @openai/codex' : undefined),
      install: () =>
        new Promise<void>((resolve, reject) => {
          finish = (error) => (error ? reject(error) : resolve());
        }),
    },
  });
  t.after(() => workbench.close());
  await workbench.checkHealth({ kind: 'agent', id: 'codex' });
  const codex = <T extends { id: string }>(health: readonly T[]) =>
    health.find((e) => e.id === 'codex')!;

  const started = codex(await workbench.installAgent('codex', { background: true }));
  assert.equal(started.state, 'installing');
  const again = codex(await workbench.installAgent('codex', { background: true }));
  assert.equal(again.state, 'installing', 'a second request joins it');
  const ended = new Promise<typeof started>((resolve) => {
    const stop = workbench.subscribe((event) => {
      if (event.type !== 'health' || codex(event.health).state === 'installing') return;
      stop();
      resolve(codex(event.health));
    });
  });
  finish!(new Error('npm install -g @openai/codex failed: EACCES'));
  const { state, detail, failed } = await ended;
  assert.deepEqual(
    [state, detail, failed],
    ['missing', 'npm install -g @openai/codex failed: EACCES', 'install'],
  );
  const checked = codex(await workbench.checkHealth({ kind: 'agent', id: 'codex' }));
  assert.equal(checked.failed, undefined, 'a check clears the failure');
});

test('an agent that is not logged in offers a browser sign-in, then is checked again', async (t) => {
  const root = await temporary(t);
  let signedIn = false;
  let finish: (() => void) | undefined;
  const workbench = await Workbench.open({
    workDirectory: join(root, 'work'),
    configPath: join(root, 'config.json'),
    version: 'test',
    mode: 'service',
    health: {
      async agent(client) {
        return client === 'cursor' && !signedIn
          ? { state: 'down', detail: 'Not signed in' }
          : { state: 'ok', detail: 'Logged in' };
      },
      async provider() {
        return { state: 'ok', detail: 'Reachable' };
      },
      loginCommand: (client) => (client === 'cursor' ? 'npx agent-sdk login' : undefined),
      logIn: (_client, onSignInUrl) =>
        new Promise<void>((resolve) => {
          onSignInUrl('https://cursor.com/loginDeepControl?challenge=x');
          finish = () => {
            signedIn = true;
            resolve();
          };
        }),
    },
  });
  t.after(() => workbench.close());
  const cursor = async () => (await workbench.state()).health.find((e) => e.id === 'cursor')!;
  await workbench.checkHealth({ kind: 'agent', id: 'cursor' });
  assert.equal((await cursor()).login, 'npx agent-sdk login');

  const done = workbench.logInAgent('cursor');
  const waiting = await cursor();
  assert.deepEqual(
    [waiting.state, waiting.signInUrl],
    ['signing-in', 'https://cursor.com/loginDeepControl?challenge=x'],
  );
  await workbench.checkHealth();
  assert.equal((await cursor()).state, 'signing-in', 'checks wait for the sign-in');

  finish!();
  const after = (await done).find((e) => e.id === 'cursor')!;
  assert.deepEqual([after.state, after.login, after.signInUrl], ['ok', undefined, undefined]);
  await assert.rejects(workbench.logInAgent('antigravity'), /cannot log in to antigravity/);
});

test('a waiting sign-in can be cancelled, and one out of time gives up quietly', async (t) => {
  const root = await temporary(t);
  let ending: 'abort' | 'timeout' = 'abort';
  const workbench = await Workbench.open({
    workDirectory: join(root, 'work'),
    configPath: join(root, 'config.json'),
    version: 'test',
    mode: 'service',
    health: {
      async agent(client) {
        return client === 'codex'
          ? { state: 'down', detail: 'Not logged in' }
          : { state: 'ok', detail: 'Logged in' };
      },
      async provider() {
        return { state: 'ok', detail: 'Reachable' };
      },
      loginCommand: (client) => (client === 'codex' ? 'codex login' : undefined),
      logIn: (_client, _onSignInUrl, signal) =>
        new Promise<void>((_resolve, reject) => {
          const end = (name: string) =>
            reject(Object.assign(new Error('codex login ended'), { name }));
          if (ending === 'timeout') setTimeout(() => end('TimeoutError'), 10);
          signal.addEventListener('abort', () => end('AbortError'));
        }),
    },
  });
  t.after(() => workbench.close());
  const codex = async () => (await workbench.state()).health.find((e) => e.id === 'codex')!;
  await workbench.checkHealth({ kind: 'agent', id: 'codex' });

  const waiting = workbench.logInAgent('codex');
  assert.equal((await codex()).state, 'signing-in');
  await workbench.cancelAgentAction('codex');
  await waiting;
  const cancelled = await codex();
  assert.deepEqual(
    [cancelled.state, cancelled.detail, cancelled.login],
    ['down', 'Sign-in cancelled', 'codex login'],
  );

  ending = 'timeout';
  await workbench.logInAgent('codex');
  assert.deepEqual(
    [(await codex()).state, (await codex()).detail],
    ['down', 'Sign-in timed out; log in again when you are ready'],
  );
});

test('a connectivity test lists the distinct agents and models of the stages, then asks each once', async (t) => {
  const root = await temporary(t);
  const configPath = join(root, 'config.json');
  await writeFile(
    configPath,
    JSON.stringify({
      agent: { client: 'claude', model: 'opus' },
      stages: {
        organize: { client: 'antigravity', model: 'gemini-a-high' },
        name: { client: 'codex' },
        present: { provider: 'gw', model: 'fast' },
      },
      providers: {
        gw: { protocol: 'anthropic-compatible', baseURL: 'https://gw.example', apiKey: 'k' },
      },
    }),
  );
  const asked: string[] = [];
  const workbench = await Workbench.open({
    workDirectory: join(root, 'work'),
    configPath,
    version: 'test',
    mode: 'service',
    testAgent: async (choice, services) => {
      asked.push(`${choice.client}/${choice.provider ?? ''}/${choice.model ?? ''}`);
      if (choice.service) assert.equal(services[choice.service]!.baseURL, 'https://gw.example');
      return choice.client === 'codex'
        ? { ok: false, elapsedMs: 3, error: 'Codex is not logged in.' }
        : { ok: true, reply: 'OK', elapsedMs: 2, inputTokens: 12, outputTokens: 1 };
    },
  });
  t.after(() => workbench.close());

  const plan = await workbench.testAgents({ dryRun: true });
  assert.deepEqual(asked, [], 'listing asks nobody');
  assert.deepEqual(plan, {
    dryRun: true,
    entries: [
      { client: 'claude', model: 'opus', stages: ['label'] },
      { client: 'antigravity', model: 'gemini-a-high', stages: ['organize'] },
      // Claude's model on its own login is not Codex's.
      { client: 'codex', stages: ['name'] },
      { client: 'claude', provider: 'gw', model: 'fast', stages: ['present'] },
    ],
  });
  const result = await workbench.testAgents({});
  assert.deepEqual(asked.sort(), [
    'antigravity//gemini-a-high',
    'claude//opus',
    'claude/gw/fast',
    'codex//',
  ]);
  assert.deepEqual(
    result.entries.map((e) => [e.client, e.outcome?.ok, e.outcome?.error]),
    [
      ['claude', true, undefined],
      ['antigravity', true, undefined],
      ['codex', false, 'Codex is not logged in.'],
      ['claude', true, undefined],
    ],
  );

  // The start dialog's choices go over the saved settings.
  const chosen = await workbench.testAgents({
    agents: { agent: { client: 'codex', model: 'gpt' }, stages: {} },
    dryRun: true,
  });
  assert.deepEqual(chosen.entries, [
    { client: 'codex', model: 'gpt', stages: ['label', 'organize', 'name', 'present'] },
  ]);
  await assert.rejects(
    workbench.testAgents({ agents: { agent: { provider: 'missing' }, stages: {} } }),
    /“missing” is not defined/,
  );
});

test('the connectivity check asks the agent for one word and reports its answer', async (t) => {
  const root = await temporary(t);
  const prompts: string[] = [];
  let answer: { output: string; usage?: object } = {
    output: ' OK \n',
    usage: { inputTokens: 40, outputTokens: 2 },
  };
  t.mock.method(ClaudeAdapter.prototype, 'run', async (c: AdapterContext) => {
    prompts.push(c.prompt);
    return { ...answer, reportedModel: 'claude-x' };
  });
  const choice = { client: 'claude' as const, model: 'opus' };
  const signal = new AbortController().signal;
  const reported: string[] = [];
  const stop = observeModelCalls((call) => reported.push(`${call.client}:${call.status}`));
  t.after(stop);
  const ok = await pingAgent(choice, {}, signal, root);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /Reply with the single word OK/);
  assert.deepEqual(
    { ...ok, elapsedMs: 0 },
    {
      ok: true,
      reply: 'OK',
      elapsedMs: 0,
      reportedModel: 'claude-x',
      inputTokens: 40,
      outputTokens: 2,
    },
  );
  assert.deepEqual(reported, ['claude:completed'], 'the home page sees the agent answer');

  answer = { output: 'OK' };
  const failed = await pingAgent(choice, {}, signal, root);
  assert.equal(failed.ok, false);
  assert.doesNotMatch(failed.error!, /Private journal|SDK run/);
});

test('the connectivity check runs Antigravity on the effort of its stage, or the one its model names', async (t) => {
  const root = await temporary(t);
  const bin = join(root, 'bin');
  await mkdir(bin);
  const fixture = fileURLToPath(new URL('./fixtures/anyagent/agy.mjs', import.meta.url));
  await writeFile(join(bin, 'agy'), `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, {
    mode: 0o755,
  });
  const log = join(root, 'agy.log');
  const saved = { PATH: process.env.PATH, FIXTURE_LOG: process.env.FIXTURE_LOG };
  process.env.PATH = bin + delimiter + (saved.PATH ?? '');
  process.env.FIXTURE_LOG = log;
  t.after(() => {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  const runs = async () =>
    (await readFile(log, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { args: string[]; prompts: string[] });
  const signal = new AbortController().signal;

  const ok = await pingAgent({ client: 'antigravity', model: 'gemini-a-high' }, {}, signal, root);
  assert.deepEqual(
    { ...ok, elapsedMs: 0 },
    { ok: true, reply: '{"turn": 1}', elapsedMs: 0, inputTokens: 150, outputTokens: 9 },
  );
  const [first] = await runs();
  assert.match(first!.prompts[0]!, /Reply with the single word OK/);
  assert.equal(first!.args[first!.args.indexOf('--model') + 1], 'gemini-a-high');
  assert.ok(!first!.args.includes('--effort'), 'the model name carries the effort');

  await pingAgent({ client: 'antigravity', model: 'gemini-a', effort: 'high' }, {}, signal, root);
  const second = (await runs())[1]!;
  assert.equal(second.args[second.args.indexOf('--effort') + 1], 'high');
});

test('the connectivity check respects Codex model-specific reasoning effort capabilities', async (t) => {
  const root = await temporary(t);
  const bin = join(root, 'bin');
  await mkdir(bin);
  const fixture = fileURLToPath(new URL('./fixtures/anyagent/codex-server.mjs', import.meta.url));
  await writeFile(join(bin, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, {
    mode: 0o755,
  });
  const codexHome = join(root, 'codex-home');
  await mkdir(codexHome);
  const log = join(root, 'codex-turns.jsonl');
  const saved = {
    PATH: process.env.PATH,
    CODEX_HOME: process.env.CODEX_HOME,
    FIXTURE_SCENARIO: process.env.FIXTURE_SCENARIO,
    FIXTURE_LOG: process.env.FIXTURE_LOG,
  };
  process.env.PATH = bin + delimiter + (saved.PATH ?? '');
  process.env.CODEX_HOME = codexHome;
  process.env.FIXTURE_LOG = log;
  t.after(() => {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  const readTurns = async () =>
    (await readFile(log, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const signal = new AbortController().signal;

  // Model supports only medium without defaultReasoningEffort:
  // configured medium uses medium, unconfigured omits effort (never sends unsupported low).
  process.env.FIXTURE_SCENARIO = 'medium-only-no-default';
  const configured = await pingAgent(
    { client: 'codex', model: 'codex-medium', effort: 'medium' },
    {},
    signal,
    root,
  );
  assert.equal(configured.ok, true, configured.error);
  const unconfigured = await pingAgent(
    { client: 'codex', model: 'codex-medium' },
    {},
    signal,
    root,
  );
  assert.equal(unconfigured.ok, true, unconfigured.error);

  // Model supports only medium with defaultReasoningEffort: 'medium':
  // unconfigured falls back to the model's supported default 'medium'.
  process.env.FIXTURE_SCENARIO = 'medium-only';
  const defaulted = await pingAgent({ client: 'codex' }, {}, signal, root);
  assert.equal(defaulted.ok, true, defaulted.error);

  const turns = await readTurns();
  assert.equal(turns.length, 3);
  assert.equal(turns[0]!.effort, 'medium');
  assert.equal('effort' in turns[1]!, false);
  assert.equal(turns[2]!.effort, 'medium');
});

test('Codex execution respects reasoning effort capabilities from the local model catalog when app-server model/list is empty', async (t) => {
  const root = await temporary(t);
  const bin = join(root, 'bin');
  const codexHome = join(root, 'codex-home');
  await mkdir(bin);
  await mkdir(codexHome);
  const fixture = fileURLToPath(new URL('./fixtures/anyagent/codex-server.mjs', import.meta.url));
  await writeFile(join(bin, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, {
    mode: 0o755,
  });
  const catalogPath = join(root, 'catalog.json');
  await writeFile(
    catalogPath,
    JSON.stringify({
      models: [
        {
          slug: 'limited',
          default_reasoning_level: 'medium',
          supported_reasoning_levels: ['medium'],
        },
      ],
    }),
  );
  await writeFile(
    join(codexHome, 'config.toml'),
    `model = "limited"\nmodel_catalog_json = ${JSON.stringify(catalogPath)}\n`,
  );
  const log = join(root, 'codex-catalog-turns.jsonl');
  const saved = {
    PATH: process.env.PATH,
    CODEX_HOME: process.env.CODEX_HOME,
    FIXTURE_SCENARIO: process.env.FIXTURE_SCENARIO,
    FIXTURE_LOG: process.env.FIXTURE_LOG,
  };
  process.env.PATH = bin + delimiter + (saved.PATH ?? '');
  process.env.CODEX_HOME = codexHome;
  process.env.FIXTURE_SCENARIO = 'empty-list-medium-only';
  process.env.FIXTURE_LOG = log;
  t.after(() => {
    clearAgentModelCache('codex');
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });

  const signal = new AbortController().signal;
  clearAgentModelCache('codex');
  const discovered = await listOwnModels('codex', signal, { refresh: true });
  const discoveredModels = Array.isArray(discovered) ? discovered : discovered.models;
  assert.deepEqual(discoveredModels, [
    {
      id: 'limited',
      isDefault: true,
      supportedEfforts: ['medium'],
      defaultEffort: 'medium',
    },
  ]);

  // 1. Connectivity check with medium configured sends medium (not unsupported low).
  const check = await pingAgent({ client: 'codex', effort: 'medium' }, {}, signal, root);
  assert.equal(check.ok, true, check.error);

  const labelCtx = {
    signal,
    runId: 'catalog-effort-test',
    budget: {
      maxModelCalls: 2,
      maxInputTokens: Number.MAX_SAFE_INTEGER,
      maxOutputTokens: 2048,
      maxRepairRounds: 0,
    },
  };
  const labelRequest = {
    messages: [
      { role: 'system' as const, content: 'Label' },
      { role: 'user' as const, content: 'Inspect' },
    ],
    maxOutputTokens: 256,
    effort: 'high' as const,
  };

  // 2. Labelling without explicit effort override falls back from pipeline high to medium.
  const unconfigured = new AnyAgentModelProvider({
    client: 'codex',
    role: 'labeler',
    stateDirectory: root,
  });
  t.after(() => unconfigured.close());
  await unconfigured.generate(labelRequest, labelCtx);

  // 3. Labelling with explicit medium sends medium.
  const explicit = new AnyAgentModelProvider({
    client: 'codex',
    role: 'labeler',
    effort: 'medium',
    stateDirectory: root,
  });
  t.after(() => explicit.close());
  await explicit.generate(labelRequest, labelCtx);

  const turns = (await readFile(log, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(
    turns.map((turn) => turn.effort),
    ['medium', 'medium', 'medium'],
  );
});

import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AnyAgent, AntigravityAdapter, FileSessionStore } from '@tracemetis/anyagent';
import { collect, temporary } from './anyagent-helpers.ts';

const fixture = fileURLToPath(new URL('./fixtures/anyagent/agy.mjs', import.meta.url));

type Logged = { args: string[]; cwd: string; prompts: string[]; definition?: string };

/** A runtime whose Antigravity backend runs the fixture in `scenario`, logging every run. */
async function antigravity(t: TestContext, scenario = 'text', effort?: string) {
  const root = await temporary(t);
  const log = join(root, 'agy.log');
  const adapter = new AntigravityAdapter({
    command: process.execPath,
    args: [fixture],
    env: { ...process.env, FIXTURE_SCENARIO: scenario, FIXTURE_LOG: log },
    ...(effort ? { effort } : {}),
  });
  const store = join(root, 'sessions');
  const runtime = new AnyAgent({ adapters: [adapter], store: new FileSessionStore(store) });
  const runs = async (): Promise<Logged[]> =>
    (await readFile(log, 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Logged);
  return { root, adapter, runtime, store, runs };
}

test('Antigravity runs a toolless workspace agent per turn and continues its conversation', async (t) => {
  const { root, adapter, runtime, store, runs } = await antigravity(t);
  const session = await runtime.createSession(
    { name: 'Goal labeler', instructions: 'Return JSON.\nNo tools.' },
    { backend: 'antigravity', model: 'gemini-a-high', workspace: root },
  );
  const run = session.start('label this', { maxOutputTokens: 50 });
  const events = await collect(run);
  const first = await run.result();
  assert.equal(first.status, 'completed', first.error);
  assert.equal(first.output, '{"turn": 1}\n');
  assert.equal(first.reportedModel, 'gemini-a-high');
  assert.deepEqual(
    first.usage,
    { inputTokens: 150, outputTokens: 9, totalTokens: 159 },
    'per-step usage of this turn, cached prompt tokens included',
  );
  assert.deepEqual(
    events.filter((e) => e.type === 'message.delta').map((e) => e.text),
    ['{"turn": 1}', '\n'],
  );
  assert.deepEqual(session.snapshot.state, { conversationId: 'conversation-fixture' });

  const resumed = await new AnyAgent({
    adapters: [adapter],
    store: new FileSessionStore(store),
  }).resumeSession(session.id, session.agent);
  const second = await resumed.start('and this', { maxOutputTokens: 50 }).result();
  assert.equal(second.status, 'completed', second.error);
  assert.equal(second.output, '{"turn": 2}\n');
  assert.deepEqual(
    second.usage,
    { inputTokens: 150, outputTokens: 9, totalTokens: 159 },
    'the result totals of the whole conversation are not counted again',
  );

  const [one, two] = await runs();
  assert.deepEqual(one!.prompts, ['label this']);
  assert.equal(one!.cwd, await realpath(root));
  for (const flag of ['--disable-slash-commands', '--input-format', '--output-format'])
    assert.ok(one!.args.includes(flag), flag);
  assert.equal(one!.args[one!.args.indexOf('--agent') + 1], 'tracemetis-goal-labeler');
  assert.equal(one!.args[one!.args.indexOf('--model') + 1], 'gemini-a-high');
  assert.ok(!one!.args.includes('--conversation') && !one!.args.includes('--effort'));
  assert.equal(
    one!.definition,
    '---\nname: tracemetis-goal-labeler\ndescription: Text-only TraceMetis agent.\ntools: []\nsubagent: false\n---\nReturn JSON.\nNo tools.\n',
    'the instructions replace Antigravity’s own, with no tools',
  );
  assert.equal(two!.args[two!.args.indexOf('--conversation') + 1], 'conversation-fixture');
  const definition = join(root, '.agents', 'agents', 'tracemetis-goal-labeler', 'agent.md');
  assert.equal((await stat(definition)).mode & 0o777, 0o600);
});

test('Antigravity passes a reasoning effort only when one is set', async (t) => {
  const { root, runtime, runs } = await antigravity(t, 'text', 'medium');
  const session = await runtime.createSession(
    { name: 'Namer', instructions: 'Name it.' },
    { backend: 'antigravity', model: 'gemini-a', workspace: root },
  );
  assert.equal((await session.start('name this').result()).status, 'completed');
  const [run] = await runs();
  assert.equal(run!.args[run!.args.indexOf('--effort') + 1], 'medium');
  assert.throws(() => new AntigravityAdapter({ effort: 'extreme' }), /reasoning effort/);
});

for (const [scenario, pattern] of [
  ['tool', /requested a tool in a text-only session/],
  ['other-agent', /did not load the workspace agent tracemetis-check/],
  ['error', /authentication required/],
  ['crash', /exited with code 3 before the turn completed/],
] as const)
  test(`an Antigravity turn fails when ${scenario}`, async (t) => {
    const { root, runtime } = await antigravity(t, scenario);
    const session = await runtime.createSession(
      { name: 'Check', instructions: 'Answer.' },
      { backend: 'antigravity', workspace: root },
    );
    const result = await session.start('go').result();
    assert.equal(result.status, 'failed');
    assert.match(result.error ?? '', pattern);
  });

test('Antigravity reports invalid token usage as missing, so an output limit rejects the turn', async (t) => {
  const { root, runtime } = await antigravity(t, 'bad-usage');
  const session = await runtime.createSession(
    { name: 'Check', instructions: 'Answer.' },
    { backend: 'antigravity', workspace: root },
  );
  const result = await session.start('go', { maxOutputTokens: 50 }).result();
  assert.equal(result.status, 'failed');
  assert.match(result.error ?? '', /output token usage/);
});

test('cancelling an Antigravity turn stops its process', async (t) => {
  const { root, runtime } = await antigravity(t, 'wait');
  const session = await runtime.createSession(
    { name: 'Long', instructions: 'Write.' },
    { backend: 'antigravity', workspace: root },
  );
  const run = session.start('go');
  for await (const event of run.events()) if (event.type === 'message.delta') run.cancel();
  assert.equal((await run.result()).status, 'cancelled');
});

test('Antigravity lists the account’s models and says when agy is missing or signed out', async (t) => {
  const { adapter } = await antigravity(t);
  const signal = new AbortController().signal;
  assert.deepEqual(await adapter.listModels(signal), [
    { id: 'gemini-a-high', name: 'Gemini A (High)', effortEmbedded: true, supportedEfforts: [] },
    { id: 'gemini-a-low', name: 'Gemini A (Low)', effortEmbedded: true, supportedEfforts: [] },
    { id: 'flash' },
  ]);
  const { adapter: signedOut } = await antigravity(t, 'signed-out');
  await assert.rejects(signedOut.listModels(signal), { code: 'BACKEND_FAILED' });
  const missing = new AntigravityAdapter({ command: '/no-such-agy-executable' });
  await assert.rejects(missing.listModels(signal), { code: 'SDK_UNAVAILABLE' });
});

test('Antigravity serves models through its own sign-in only', async (t) => {
  const root = await temporary(t);
  const runtime = new AnyAgent({
    adapters: [new AntigravityAdapter()],
    services: { team: { baseURL: 'https://gateway.example/v1', model: 'm', apiKey: 'k' } },
  });
  assert.deepEqual(runtime.modelServices()[0]?.backends, []);
  await assert.rejects(
    runtime.createSession(
      { name: 'Check', instructions: 'Answer.' },
      { backend: 'antigravity', workspace: root, llm: 'team' },
    ),
    { code: 'UNSUPPORTED_LLM_SERVICE' },
  );
  await assert.rejects(
    runtime.createSession(
      { name: 'Check', instructions: 'Answer.' },
      { backend: 'antigravity', workspace: root, options: { effort: 'high' } },
    ),
    { code: 'UNSUPPORTED_OPTION' },
  );
});

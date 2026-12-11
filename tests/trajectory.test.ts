import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { RunContext, SourceRef, TraceBatch, TraceEvent, TraceSource } from '@tracemetis/core';
import { createActionIntentCheck, type Action, type ActionIntent } from '@tracemetis/core';
import { claudeCodeSource, codexSource, groupActions } from '@tracemetis/trajectory';
import claudePlugin from '@tracemetis/trajectory/claude-code';
import codexPlugin from '@tracemetis/trajectory/codex';
import actionsPlugin from '@tracemetis/trajectory/actions';

const ctx: RunContext = {
  signal: new AbortController().signal,
  runId: 'test',
  budget: { maxModelCalls: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRepairRounds: 0 },
};

async function fixture(t: TestContext, content: string | Buffer) {
  const dir = await mkdtemp(join(tmpdir(), 'trajectory-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'trace.jsonl');
  await writeFile(path, content);
  return { path, source: { uri: pathToFileURL(path).href, locator: 'file' } };
}

function jsonl(rows: unknown[]) {
  return rows.map((row) => JSON.stringify(row) + '\n').join('');
}

async function read(adapter: TraceSource, source: SourceRef, cursor?: string, context = ctx) {
  const events: TraceEvent[] = [];
  let next: string | undefined;
  let complete = false;
  for await (const batch of adapter.read(source, context, cursor)) {
    assert.equal(complete, false, 'only the final batch can be complete');
    events.push(...batch.events);
    next = batch.cursor;
    complete = batch.complete;
  }
  assert.ok(complete);
  assert.ok(next);
  return { events, cursor: next };
}

function claude(uuid: string, type: string, content: unknown, fields = {}) {
  return { sessionId: 's', uuid, type, message: { content }, ...fields };
}
const call = (id: string, name: string) => ({
  type: 'tool_use',
  id,
  name,
  input: { file_path: 'src/例.ts' },
});
const result = (id: string, error = false) => ({
  type: 'tool_result',
  tool_use_id: id,
  content: 'output',
  is_error: error,
});

async function reviewIntents(events: readonly TraceEvent[], actions: readonly Action[]) {
  let intents: readonly ActionIntent[] = [];
  const check = createActionIntentCheck({
    id: 'test.intent-review',
    version: '1',
    execution: 'deterministic',
    target: 'analysis.snapshot',
    async check(_snapshot, inputs) {
      assert.deepEqual(Object.keys(inputs).sort(), ['actions', 'intents']);
      assert.equal(inputs.actions, actions);
      intents = inputs.intents;
      return [];
    },
  });
  const sessionId = events[0]!.sessionId;
  await check.check(
    {
      schemaVersion: '0.1',
      runId: ctx.runId,
      sessionId,
      revision: 1,
      goals: [],
      constraints: [],
      assignments: [],
      relations: [],
      uncertainties: [],
    },
    { 'trace.events': events, 'trace.actions': actions },
    { ...ctx, sessionId, revision: 1, locale: 'en' },
  );
  return intents;
}

test('Claude preserves blocks, groups calls and binds late results within their scope', async (t) => {
  const rows = [
    claude('p1', 'user', '检查'),
    claude('a', 'assistant', [
      { type: 'thinking', thinking: 'separate reasoning' },
      call('1', 'Read'),
      call('2', 'Read'),
    ]),
    claude('b', 'assistant', [
      call('3', 'Write'),
      call('4', 'Write'),
      call('5', 'TodoWrite'),
      call('6', 'TodoWrite'),
    ]),
    claude('r', 'user', [result('2', true), result('1')]),
    claude('child', 'user', 'child task', { agentId: 'child' }),
    claude('c', 'assistant', [{ type: 'text', text: 'complete' }]),
    claude('p2', 'user', [{ type: 'text', text: '再试一次' }]),
    claude('r2', 'user', [result('3')]),
  ];
  const { source, path } = await fixture(t, jsonl(rows));
  const { events } = await read(claudeCodeSource, source);
  assert.equal(events[1]!.kind, 'reasoning');
  const actions = groupActions(events);
  // A user message with block content is harness text, not a request.
  assert.deepEqual(
    actions.map((a) => a.kind),
    ['user', 'tool', 'tool', 'tool', 'tool', 'tool', 'user', 'assistant'],
  );
  assert.equal(actions[1]!.description, 'Read ×2: src/例.ts [1 failed]');
  assert.deepEqual(
    actions[1]!.eventIds.map((id) => events.find((e) => e.id === id)!.toolCallId),
    ['1', '2', '2', '1'],
  );
  assert.equal(actions[6]!.agentId, 'child');
  assert.equal(actions[0]!.turnId, actions[7]!.turnId);
  assert.deepEqual(
    actions[2]!.eventIds.map((id) => events.find((e) => e.id === id)!.toolCallId),
    ['3', '3'],
  );
  assert.ok(
    actions.every((a) => a.id === a.eventIds[0] && !a.description.includes('separate reasoning')),
  );
  const bytes = await readFile(path);
  for (const e of events) {
    const match = /^bytes:(\d+)-(\d+)$/.exec(e.source.locator)!;
    const raw = JSON.parse(bytes.subarray(Number(match[1]), Number(match[2])).toString());
    assert.ok(e.id.includes('uuid:' + raw.uuid + '/'));
    assert.equal(e.source.uri, source.uri);
  }
});

test('Codex rollout uses canonical items once and resumes across context and split UTF-8', async (t) => {
  const response = (payload: object) => ({ type: 'response_item', payload });
  const rows = [
    { type: 'session_meta', payload: { id: 's' } },
    { type: 'turn_context', payload: { turn_id: 'turn-1' } },
    { type: 'event_msg', payload: { type: 'user_message', message: '检查' } },
    response({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '检查' }] }),
    response({ type: 'reasoning', summary: [{ type: 'summary_text', text: 'reasoning' }] }),
    response({
      type: 'function_call',
      call_id: 'c',
      name: 'exec_command',
      arguments: '{"cmd":"ls"}',
    }),
    response({ type: 'function_call_output', call_id: 'c', output: '结果' }),
    response({ type: 'custom_tool_call', name: 'apply_patch', call_id: 'patch', input: 'edit' }),
    response({ type: 'custom_tool_call_output', call_id: 'patch', output: 'ok' }),
    { type: 'event_msg', payload: { type: 'agent_message', message: 'done' } },
    response({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'done' }],
    }),
  ];
  const bytes = Buffer.from(jsonl(rows));
  const split = bytes.indexOf('结果') + 1;
  const { source, path } = await fixture(t, bytes.subarray(0, split));
  const first = await read(codexSource, source);
  assert.deepEqual(
    first.events.map((e) => e.kind),
    ['user-message', 'reasoning', 'tool-call'],
  );
  const idle = await read(codexSource, source, first.cursor);
  assert.deepEqual(idle, { events: [], cursor: first.cursor });
  await appendFile(path, bytes.subarray(split));
  const second = await read(codexSource, source, first.cursor);
  const full = await read(codexSource, source);
  assert.deepEqual([...first.events, ...second.events], full.events);
  assert.deepEqual(
    groupActions(full.events).map((a) => a.description),
    ['检查', 'exec_command: ls', 'apply_patch: edit', 'done'],
  );
  assert.ok(full.events.every((e) => e.turnId === 'turn-1' && e.sessionId === 'codex:s'));
  assert.equal(new Set(full.events.map((e) => e.id)).size, full.events.length);
});

test('Codex exec preserves command outcomes and reused item IDs across turns', async (t) => {
  const run = (code: number) => [
    { type: 'turn.started' },
    { type: 'item.started', item: { id: 'item_0', type: 'command_execution', command: 'test' } },
    {
      type: 'item.completed',
      item: { id: 'item_0', type: 'command_execution', aggregated_output: 'out', exit_code: code },
    },
    { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'done' } },
  ];
  const { source } = await fixture(
    t,
    jsonl([{ type: 'thread.started', thread_id: 'thread' }, ...run(1), ...run(0)]),
  );
  const { events } = await read(codexSource, source);
  assert.equal(new Set(events.map((e) => e.id)).size, events.length);
  assert.deepEqual(
    groupActions(events).map((a) => a.description),
    ['command_execution: test [1 failed]', 'done', 'command_execution: test', 'done'],
  );
});

test('review evidence respects agent boundaries, grouped calls and redactions', async (t) => {
  const thinking = (text: string) => ({ type: 'thinking', thinking: text });
  const { source } = await fixture(
    t,
    jsonl([
      claude('u', 'user', 'inspect'),
      claude('a', 'assistant', [
        thinking('History.\n\nA detail. I will read A. Another detail.'),
        call('a', 'Read'),
      ]),
      claude('b', 'assistant', [thinking('现状如此。我要读取 B。观察结束。')]),
      claude('c', 'assistant', [thinking('I should inspect the child.')], { agentId: 'child' }),
      claude('r', 'user', [result('a')]),
      claude('d', 'assistant', [call('b', 'Read')]),
      claude('e', 'assistant', [{ type: 'text', text: 'child message' }], { agentId: 'child' }),
      claude('f', 'assistant', [
        thinking('Measured 42.'),
        { type: 'redacted_thinking' },
        { type: 'text', text: 'Done' },
      ]),
      claude('g', 'assistant', [thinking('I will start another task.')]),
      claude('v', 'user', 'new turn'),
      claude('h', 'assistant', [call('c', 'Write')]),
      claude('z', 'assistant', [thinking('I will wait.')]),
    ]),
  );
  const { events } = await read(claudeCodeSource, source);
  const actions = groupActions(events);
  const before = JSON.stringify(actions);
  const intents = await reviewIntents(events, actions);
  assert.deepEqual(
    intents.map((i) => [i.text, i.selection]),
    [
      ['I will read A.', 'intent-cue'],
      // Sentences split only at whitespace after their end mark.
      ['现状如此。我要读取 B。观察结束。', 'intent-cue'],
      ['I should inspect the child.', 'intent-cue'],
      ['Measured 42.', 'last-sentence'],
      // Reasoning before a user message belongs to the agent's next step after it.
      ['I will start another task.', 'intent-cue'],
    ],
  );
  assert.equal(
    intents[4]!.actionEventId,
    events.find((e) => e.kind === 'tool-call' && e.toolCallId === 'c')!.id,
  );
  assert.equal(intents[0]!.actionId, intents[1]!.actionId);
  assert.notEqual(intents[0]!.actionEventId, intents[1]!.actionEventId);
  for (const intent of intents) {
    const reason = events.find((e) => e.id === intent.reasoningEventId)!;
    const action = actions.find((a) => a.id === intent.actionId)!;
    assert.equal(reason.agentId, action.agentId);
    assert.deepEqual(intent.source, reason.source);
    assert.ok(action.eventIds.includes(intent.actionEventId));
    assert.ok(!action.eventIds.includes(reason.id));
    assert.ok(!before.includes(intent.text));
  }
  assert.equal(JSON.stringify(actions), before);
});

test('a restored event prefix keeps pending Codex intent when the next batch extends an action', async (t) => {
  const item = (payload: object) => ({ type: 'response_item', payload });
  const { path, source } = await fixture(
    t,
    jsonl([
      { type: 'session_meta', payload: { id: 's' } },
      { type: 'turn_context', payload: { turn_id: 'one' } },
      item({
        type: 'function_call',
        call_id: 'first',
        name: 'read',
        arguments: '{"file_path":"a"}',
      }),
      item({ type: 'reasoning', summary: [{ type: 'summary_text', text: 'Next I will read B.' }] }),
    ]),
  );
  const first = await read(codexSource, source);
  const original = groupActions(first.events);
  assert.deepEqual(await reviewIntents(first.events, original), []);
  // Persist only the inputs needed to replay this slice, including the trailing reasoning.
  const saved = path + '.checkpoint-fixture';
  await writeFile(saved, JSON.stringify(first));
  await appendFile(
    path,
    jsonl([
      item({ type: 'function_call_output', call_id: 'first', output: 'ok' }),
      item({
        type: 'function_call',
        call_id: 'second',
        name: 'read',
        arguments: '{"file_path":"b"}',
      }),
    ]),
  );
  const restored: typeof first = JSON.parse(await readFile(saved, 'utf8'));
  const tail = await read(codexSource, source, restored.cursor);
  const merged = [...restored.events, ...tail.events];
  const actions = groupActions(merged);
  const resumed = await reviewIntents(merged, actions);
  assert.equal(actions.length, 1);
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0]!.text, 'Next I will read B.');
  assert.equal(resumed[0]!.actionId, original[0]!.id);
  assert.equal(resumed[0]!.actionEventId, tail.events[1]!.id);
  const full = await read(codexSource, source);
  assert.deepEqual(resumed, await reviewIntents(full.events, groupActions(full.events)));
});

test('a bounded read ignores concurrent appends, and intermediate cursors resume exactly', async (t) => {
  const rows = Array.from({ length: 130 }, (_, i) =>
    claude(String(i), 'assistant', [{ type: 'text', text: 'ok' }]),
  );
  const { path, source } = await fixture(t, jsonl(rows));
  const iterator = claudeCodeSource.read(source, ctx)[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.ok(!first.done && !first.value.complete);
  const extra = claude('extra', 'user', 'next');
  await appendFile(path, jsonl([extra]));
  const last = await iterator.next();
  assert.ok(!last.done && last.value.complete);
  assert.equal(last.value.events.length, 2);
  assert.ok((await iterator.next()).done);
  const rest = await read(claudeCodeSource, source, first.value.cursor);
  const tail = await read(claudeCodeSource, source, last.value.cursor);
  assert.equal(tail.events.length, 1);
  assert.deepEqual(rest.events, [...last.value.events, ...tail.events]);
});

test('cursors reject changed input, malformed complete records fail at their byte and aborted reads fail', async (t) => {
  const row = jsonl([claude('a', 'user', '中')]);
  const { path, source } = await fixture(t, row);
  const first = await read(claudeCodeSource, source);
  assert.deepEqual(await read(claudeCodeSource, source, first.cursor), {
    events: [],
    cursor: first.cursor,
  });
  const legacy = JSON.parse(first.cursor) as { input: string };
  legacy.input = JSON.stringify([...(JSON.parse(legacy.input) as string[]), '16777230', '4242']);
  assert.deepEqual(
    await read(claudeCodeSource, source, JSON.stringify(legacy)),
    { events: [], cursor: first.cursor },
    'a cursor that also names a device and inode resumes',
  );
  const other = await fixture(t, row);
  await assert.rejects(read(claudeCodeSource, other.source, first.cursor), /cursor/);
  await assert.rejects(read(codexSource, source, first.cursor), /cursor/);
  await assert.rejects(read(codexSource, source), /Claude Code/);
  await appendFile(path, 'broken\n');
  await assert.rejects(
    read(claudeCodeSource, source, first.cursor),
    new RegExp('byte ' + Buffer.byteLength(row)),
  );
  await writeFile(path, '');
  await assert.rejects(read(claudeCodeSource, source, first.cursor), {
    name: 'TraceRewrittenError',
  });
  await assert.rejects(
    read(claudeCodeSource, source, undefined, { ...ctx, signal: AbortSignal.abort() }),
    { name: 'AbortError' },
  );
});

test('resuming after a whitespace-only fragment preserves event IDs and evidence', async (t) => {
  for (const [name, newline, padding, continuation = ''] of [
    ['LF with spaces', '\n', '  '],
    ['CRLF with a tab', '\r\n', '\t'],
    ['split CRLF', '\r\n', '\r', '\n'],
    ['padding across read chunks', '\n', ' '.repeat(65536) + '\t'],
  ] as const) {
    await t.test(name, async (t) => {
      const header = JSON.stringify({ type: 'session_meta', payload: { id: 's' } });
      const prefix = header + newline + newline;
      const { path, source } = await fixture(t, prefix);
      const start = await read(codexSource, source);
      await appendFile(path, padding);

      for (const cursor of [undefined, start.cursor]) {
        let partial: TraceBatch | undefined;
        for await (const batch of codexSource.read(source, ctx, cursor)) partial = batch;
        assert.ok(partial?.complete);
        assert.deepEqual(partial.events, []);
        assert.equal(partial.cursor, start.cursor);
        assert.equal(partial.pendingRecord, false);
      }

      const row = {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '检查' }],
        },
      };
      await appendFile(path, continuation + JSON.stringify(row) + newline);
      const resumed = await read(codexSource, source, start.cursor);
      const full = await read(codexSource, source);

      assert.deepEqual(resumed.events, full.events);
      assert.equal(resumed.cursor, full.cursor);

      const legacyPrefix = prefix + padding;
      const legacyCursor = JSON.stringify({
        ...(JSON.parse(start.cursor) as Record<string, unknown>),
        offset: Buffer.byteLength(legacyPrefix),
        hash: createHash('sha256').update(legacyPrefix).digest('hex'),
      });
      assert.deepEqual(await read(codexSource, source, legacyCursor), resumed);
    });
  }
});

test('a complete final record without LF keeps its evidence range after a CRLF append', async (t) => {
  const row = claude('p', 'user', '例'.repeat(30000));
  const { source, path } = await fixture(t, JSON.stringify(row));
  const first = await read(claudeCodeSource, source);
  assert.equal(first.events.length, 1);
  await appendFile(path, '\r\n' + jsonl([claude('next', 'assistant', 'done')]));
  const next = await read(claudeCodeSource, source, first.cursor);
  assert.deepEqual((await read(claudeCodeSource, source)).events, [
    ...first.events,
    ...next.events,
  ]);
});

test('Codex retains a user request alongside injected context', async (t) => {
  const wrapper = { type: 'input_text', text: '<environment_context>cwd</environment_context>' };
  const message = (content: unknown[]) => ({
    type: 'response_item',
    payload: { type: 'message', role: 'user', content },
  });
  const { source } = await fixture(
    t,
    jsonl([
      { type: 'session_meta', payload: { id: 's' } },
      message([wrapper]),
      message([wrapper, { type: 'input_text', text: 'Run tests' }]),
    ]),
  );
  const { events } = await read(codexSource, source);
  assert.deepEqual(
    events.map((e) => e.kind),
    ['unknown', 'user-message'],
  );
  assert.deepEqual(
    groupActions(events).map((a) => a.description),
    ['Run tests'],
  );
});

test('public plugin definitions create both sources and execute the action stage', async () => {
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  for (const plugin of [claudePlugin, codexPlugin, actionsPlugin]) {
    assert.throws(() => plugin.parseConfig({}));
    const instance = await plugin.create(
      plugin.parseConfig(undefined),
      {},
      { signal: ctx.signal, logger },
    );
    if ('run' in instance.service) {
      assert.equal(instance.service.scope, 'session');
      assert.deepEqual(
        await instance.service.run(
          { inputs: { 'trace.events': [] } },
          { ...ctx, locale: 'en', sessionId: 'test', revision: 1 },
        ),
        [],
      );
    } else {
      assert.equal(typeof instance.service.read, 'function');
    }
    await instance.dispose();
    await instance.dispose();
  }
});

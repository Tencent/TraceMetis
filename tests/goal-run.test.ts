import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { GoalRun, type GoalRunView } from '../packages/cli/dist/goal-run.js';
import { runGoalAnalysis } from '../packages/cli/dist/analyze.js';
import { CliModelProvider } from '@tracemetis/model-cli';
import type { ModelRequest, ModelResponse, SessionStageContext } from '@tracemetis/core';

const context: SessionStageContext = {
  runId: 'run',
  sessionId: '',
  revision: 1,
  locale: 'en',
  signal: new AbortController().signal,
  budget: {
    maxModelCalls: 20,
    maxInputTokens: 100000,
    maxOutputTokens: 100000,
    maxRepairRounds: 0,
  },
};
type Input = {
  k: number;
  from: number;
  to: number;
  last: boolean;
  /** Lines of the actions with updated evidence. */
  updated: string[];
  prompt: string;
};
const section = (prompt: string, heading: RegExp) => {
  const start = prompt.search(heading);
  if (start < 0) return [];
  const rest = prompt.slice(start).split('\n').slice(1);
  const end = rest.findIndex((l) => l.startsWith('## '));
  return rest.slice(0, end < 0 ? undefined : end).filter((l) => /^\d+\. |^- Action /u.test(l));
};
/** Answers the labeler with ops read off batch.md and the namer with one box per node. */
function answer(prompt: string, state: { failures: number; rejects: number }, labels: Input[]) {
  if (prompt.includes('Write `names.json` per `NAMES.md`')) {
    const ids = [...prompt.matchAll(/\*\*(g\d+)\*\*/gu)].map((m) => m[1]!);
    return (
      '```json\n' +
      JSON.stringify({
        names: Object.fromEntries(ids.map((id) => [id, 'Complete task'])),
        results: Object.fromEntries(ids.map((id) => [id, ''])),
      }) +
      '\n```'
    );
  }
  const range = /Batch (\d+) \(actions (\d+)–(\d+)\)/u.exec(prompt)!;
  const [k, from, to] = [Number(range[1]), Number(range[2]), Number(range[3])];
  const last = prompt.includes('This is the final batch');
  const updated = section(prompt, /^## Previously Labeled Actions with Updated Evidence/mu);
  labels.push({ k, from, to, last, updated, prompt });
  if (state.failures-- > 0) throw new Error('fixture model interrupted');
  const ops: object[] = [];
  if (!prompt.includes('**g1**'))
    ops.push({
      op: 'add',
      id: 'g1',
      parent: null,
      name: 'Complete task',
      summary: '',
      progress: 'Started',
      evidence: [{ action: 1 }],
    });
  if (state.rejects-- > 0) ops.push({ op: 'label', action: from, goal: 'g9', why: 'Missing' });
  for (let n = from; n <= to; n++)
    ops.push({
      op: 'label',
      action: n,
      goal: 'g1',
      why: 'Action ' + n,
      ...(k === 1 && n === 1 && !last ? { pending: 'later results' } : {}),
    });
  for (const line of updated)
    ops.push({
      op: 'label',
      action: Number(line.split('.')[0]),
      goal: 'g1',
      why: 'New evidence: ' + line,
    });
  if (last)
    for (const line of section(prompt, /^## Pending Actions/mu))
      ops.push({
        op: 'label',
        action: Number(/Action (\d+)/u.exec(line)![1]),
        goal: 'g1',
        why: 'Result confirmed',
      });
  ops.push({
    op: 'set',
    id: 'g1',
    progress: 'Observed ' + to + ' actions',
    ...(last ? { summary: 'Task complete' } : {}),
  });
  return '```ops\n' + ops.map((o) => JSON.stringify(o)).join('\n') + '\n```';
}

function fixtureModel() {
  const labels: Input[] = [];
  const state = { failures: 0, rejects: 0 };
  const generate = async (request: ModelRequest): Promise<ModelResponse> => ({
    model: 'fixture',
    content: answer(request.messages.at(-1)!.content, state, labels),
    inputTokens: 1,
    outputTokens: 1,
  });
  return {
    generate,
    labels,
    fail: () => {
      state.failures = 1;
    },
    reject: (n = 1) => {
      state.rejects = n;
    },
  };
}

const message = (n: number) => ({
  sessionId: 'live',
  uuid: 'm' + n,
  type: 'assistant',
  message: { content: [{ type: 'text', text: 'Step ' + n }] },
});
const jsonl = (rows: readonly unknown[]) => rows.map((r) => JSON.stringify(r) + '\n').join('');
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'goal-run-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'trace.jsonl');
  await writeFile(file, '');
  const model = fixtureModel();
  const updates: GoalRunView[] = [];
  async function open(name = 'run', format: 'claude-code' | 'codex' = 'claude-code') {
    const directory = join(root, name);
    await mkdir(directory, { recursive: true });
    return GoalRun.open({
      directory,
      input: file,
      format,
      context,
      batch: { min: 8, max: 14 },
      models: (_directory, actions, events) => ({
        labeler: {
          provider: model,
          model: 'fixture',
          system: 'fixture',
          maxOutputTokens: 1000,
          fixRounds: 0,
          attempts: 1,
          actionSources: Object.fromEntries(
            actions.map((a) => [a.id, events.find((e) => e.id === a.id)!.source]),
          ),
        },
        async close() {},
      }),
      async onUpdate(view) {
        updates.push(view);
      },
    });
  }
  return { root, file, model, updates, open };
}
const pending = (view: GoalRunView) =>
  view.batches
    .at(-1)!
    .result.state.labels.labels.filter((l) => l.pending)
    .map((l) => l.action);

test('complete replay and appended reads publish the same successive trees without future actions', async (t) => {
  const f = await fixture(t);
  const rows = Array.from({ length: 25 }, (_, i) => message(i));
  await writeFile(f.file, jsonl(rows));
  const full = await f.open('full');
  const fullView = await full.update(true);
  assert.deepEqual(
    fullView.batches.map((b) => [b.record.from, b.record.to, b.record.last]),
    [
      [1, 8, false],
      [9, 16, false],
      [17, 24, false],
      [25, 25, true],
    ],
  );
  assert.deepEqual(
    f.model.labels.map((i) => i.to),
    [8, 16, 24, 25],
  );
  assert.doesNotMatch(f.model.labels[0]!.prompt, /Step 8\b/);
  await writeFile(f.file, jsonl(rows.slice(0, 3)));
  let live = await f.open('live');
  assert.equal((await live.update()).batches.length, 0);
  for (const [start, end] of [
    [3, 9],
    [9, 17],
    [17, 25],
  ]) {
    await appendFile(f.file, jsonl(rows.slice(start, end)));
    live = await f.open('live');
    await live.update();
  }
  const before = f.model.labels.length;
  const idle = await live.update();
  assert.equal(f.model.labels.length, before);
  assert.equal(idle.bufferedActions, 1);
  assert.equal(idle.checkpoint.finished, false);
  assert.deepEqual(pending(idle), [1]);
  const final = await live.update(true);
  assert.deepEqual(
    final.batches.map((b) => b.result.snapshot),
    fullView.batches.map((b) => b.result.snapshot),
  );
  assert.deepEqual(pending(final), []);
  assert.equal(final.checkpoint.finished, true);
  await live.update(true);
  assert.equal(f.model.labels.length, before + 1);
  const directory = join(f.root, 'live', final.batches[0]!.record.directory);
  for (const name of [
    'batch.md',
    'labels.json',
    'state.json',
    'changes.json',
    'ops.json',
    'display.json',
  ])
    await readFile(join(directory, name));
});

test('late tool results revise an existing assignment while action count is unchanged', async (t) => {
  const f = await fixture(t);
  const call = {
    sessionId: 'live',
    uuid: 'tool',
    type: 'assistant',
    message: {
      content: [{ type: 'tool_use', id: 'call', name: 'Write', input: { file_path: 'report' } }],
    },
  };
  await writeFile(f.file, jsonl([call, ...Array.from({ length: 8 }, (_, i) => message(i))]));
  const run = await f.open();
  await run.update();
  assert.equal(run.view.batches.length, 1);
  await appendFile(
    f.file,
    jsonl([
      {
        sessionId: 'live',
        uuid: 'result',
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'call', is_error: true, content: 'failed' },
          ],
        },
      },
    ]),
  );
  await run.update();
  assert.equal(run.view.observedActions, 9);
  assert.equal(run.view.batches.length, 2);
  const input = f.model.labels.at(-1)!;
  assert.ok(input.from > input.to);
  assert.equal(input.updated.length, 1);
  assert.match(input.updated[0]!, /^1\. .*failed/u);
  const labels = run.view.batches.at(-1)!.result.state.labels.labels;
  assert.match(String(labels.find((l) => l.action === 1)!.why), /^New evidence/u);
  const restored = await f.open();
  await restored.update();
  assert.equal(restored.view.batches.length, 2);
});

test('a completed tree can continue after an append that extends its last action', async (t) => {
  const f = await fixture(t);
  const tool = (id: string) => ({
    sessionId: 'live',
    uuid: id,
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: id } }] },
  });
  await writeFile(f.file, jsonl([tool('first')]));
  const run = await f.open();
  await run.update(true);
  await appendFile(f.file, jsonl([tool('second')]));
  await run.update();
  assert.equal(run.view.observedActions, 1);
  assert.equal(run.view.checkpoint.finished, false);
  assert.match(f.model.labels.at(-1)!.updated[0]!, /^1\. /u);
  await run.update(true);
  assert.equal(run.view.checkpoint.finished, true);
  assert.ok(f.model.labels.at(-1)!.from > f.model.labels.at(-1)!.to);
});

test('a whitespace-only tail leaves the cursor unchanged and allows finalization', async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, jsonl([message(1)]));
  const run = await f.open();
  const before = await run.update();
  await appendFile(f.file, ' \t');

  const final = await run.update(true);
  assert.equal(final.checkpoint.cursor, before.checkpoint.cursor);
  assert.equal(final.checkpoint.pendingRecord, false);
  assert.equal(final.checkpoint.finished, true);
});

test('incomplete trailing UTF-8 and JSON stay buffered and prevent finalization', async (t) => {
  const f = await fixture(t);
  const row = message(1);
  row.message.content[0]!.text = 'Step 1 — 完成';
  const bytes = Buffer.from(jsonl([row]));
  const split = bytes.indexOf(Buffer.from('完成')) + 1;
  await writeFile(f.file, bytes.subarray(0, split));
  let run = await f.open();
  await run.update();
  assert.equal(f.model.labels.length, 0);
  await assert.rejects(run.update(true), /incomplete trailing/);
  await appendFile(f.file, bytes.subarray(split));
  run = await f.open();
  await run.update(true);
  assert.equal(run.view.batches.at(-1)!.result.snapshot.assignments.length, 1);
});

test('interrupted model calls preserve committed batches and buffered input across restart', async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, jsonl(Array.from({ length: 9 }, (_, i) => message(i))));
  let run = await f.open();
  await run.update();
  const first = run.view.batches[0]!.result.snapshot;
  f.model.fail();
  await appendFile(f.file, jsonl(Array.from({ length: 8 }, (_, i) => message(i + 9))));
  await assert.rejects(run.update(), /interrupted/);
  run = await f.open();
  assert.equal(run.view.batches.length, 1);
  await run.update(true);
  assert.deepEqual(run.view.batches[0]!.result.snapshot, first);
  assert.deepEqual(
    f.model.labels.map((i) => i.from),
    [1, 9, 9, 17],
  );
});

test('source rewrites and truncation fail before any new model call', async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, jsonl(Array.from({ length: 9 }, (_, i) => message(i))));
  const run = await f.open();
  await run.update();
  const bytes = await readFile(f.file, 'utf8');
  const count = f.model.labels.length;
  await writeFile(f.file, bytes.replace('Step 0', 'Step X'));
  await assert.rejects(run.update(), /trace bytes changed/);
  await writeFile(f.file, '');
  await assert.rejects(run.update(), /trace bytes changed/);
  assert.equal(f.model.labels.length, count);
});

test('an unaccepted final batch is kept with its issues and not relabeled', async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, jsonl([message(1)]));
  f.model.reject(1);
  let run = await f.open();
  await run.update(true);
  assert.equal(f.model.labels.length, 1);
  assert.equal(run.view.batches[0]!.result.accepted, false);
  run = await f.open();
  await run.update(true);
  assert.equal(f.model.labels.length, 1);
  assert.equal(run.view.batches.length, 1);
  assert.equal(run.view.batches[0]!.result.snapshot.revision, 1);
  assert.equal(run.view.batches[0]!.result.accepted, false);
});

test('CLI watch publishes each batch with names, stops without finalizing, and resumes to finish', async (t) => {
  const f = await fixture(t);
  const abort = new AbortController();
  t.mock.method(CliModelProvider.prototype, 'generate', f.model.generate);
  await writeFile(f.file, jsonl(Array.from({ length: 9 }, (_, i) => message(i))));
  const args = [
    'claude-code',
    f.file,
    '--out',
    join(f.root, 'session.goals.json'),
    '--run-dir',
    join(f.root, 'cli'),
    '--engine',
    'cli',
    '--model',
    'fixture',
    '--batch-min',
    '8',
    '--batch-max',
    '14',
  ];
  const states: { revision: number; finished: boolean; current?: { stage: string } }[] = [];
  let appending: Promise<void> | undefined;
  const code = await runGoalAnalysis(
    [...args, '--watch', '--poll-ms', '5'],
    {
      stdout(text) {
        const state = JSON.parse(text) as {
          revision: number;
          finished: boolean;
          current?: { stage: string };
        };
        states.push(state);
        if (state.revision === 1 && !appending)
          appending = appendFile(
            f.file,
            jsonl(Array.from({ length: 8 }, (_, i) => message(i + 9))),
          );
        if (state.revision === 2) abort.abort();
      },
      stderr() {},
    },
    { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]) },
  );
  await appending;
  assert.equal(code, 130);
  assert.deepEqual([...new Set(states.filter((s) => s.revision).map((s) => s.revision))], [1, 2]);
  assert.ok(
    states.some((s) => s.current?.stage === 'label'),
    'progress is published mid-batch',
  );
  assert.ok(states.every((s) => !s.finished));
  let errors = '';
  const finished = await runGoalAnalysis([...args, '--resume', '--finish'], {
    stdout() {},
    stderr(text) {
      errors += text;
    },
  });
  assert.equal(finished, 0, errors);
  const status = JSON.parse(await readFile(join(f.root, 'session.goals.state.json'), 'utf8')) as {
    finished: boolean;
    revision: number;
  };
  assert.equal(status.finished, true);
  assert.equal(status.revision, 3);
  const display = JSON.parse(
    await readFile(join(f.root, 'session.goals.display.json'), 'utf8'),
  ) as { goals: Record<string, { short?: string }> };
  assert.equal(display.goals.g1!.short, 'Complete task');
});

test('Codex complete replay and append resume use identical incremental snapshots', async (t) => {
  const f = await fixture(t);
  const header = { type: 'session_meta', payload: { id: 'codex-live' } };
  const rows = Array.from({ length: 17 }, (_, i) => ({
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'assistant',
      id: 'm' + i,
      content: [{ type: 'output_text', text: '动作 ' + i }],
    },
  }));
  await writeFile(f.file, jsonl([header, ...rows]));
  const full = await f.open('full', 'codex');
  await full.update(true);
  await writeFile(f.file, jsonl([header, ...rows.slice(0, 9)]));
  let live = await f.open('live', 'codex');
  await live.update();
  await appendFile(f.file, jsonl(rows.slice(9)));
  live = await f.open('live', 'codex');
  await live.update(true);
  assert.deepEqual(
    live.view.batches.map((b) => b.result.snapshot),
    full.view.batches.map((b) => b.result.snapshot),
  );
});

test('failed updates can retry the same runner without skipping observed evidence', async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, jsonl(Array.from({ length: 17 }, (_, i) => message(i))));
  const run = await f.open();
  f.model.fail();
  await assert.rejects(run.update(), /interrupted/);
  await run.update(true);
  assert.deepEqual(
    f.model.labels.map((i) => i.from),
    [1, 1, 9, 17],
  );
});

test('duplicate appends are no-ops; conflicting repeated events fail before model calls', async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, jsonl([message(1)]));
  const run = await f.open();
  await run.update(true);
  await appendFile(f.file, jsonl([message(1)]));
  await run.update();
  assert.equal(run.view.checkpoint.finished, true);
  assert.equal(f.model.labels.length, 1);
  const changed = message(1);
  changed.message.content[0]!.text = 'changed';
  await appendFile(f.file, jsonl([changed]));
  await assert.rejects(run.update(), /Conflicting repeated/);
  assert.equal(f.model.labels.length, 1);
});

test('empty and reasoning-only traces finish without model calls', async (t) => {
  const f = await fixture(t);
  const run = await f.open();
  await run.update(true);
  assert.equal(run.view.checkpoint.finished, true);
  await appendFile(
    f.file,
    jsonl([
      {
        sessionId: 'live',
        uuid: 'thinking',
        type: 'assistant',
        message: { content: [{ type: 'thinking', thinking: 'no action yet' }] },
      },
    ]),
  );
  await run.update();
  assert.equal(run.view.checkpoint.finished, false);
  await run.update(true);
  assert.equal(run.view.checkpoint.finished, true);
  assert.equal(f.model.labels.length, 0);
});

test('invalid checkpoint counters and corrupted committed snapshots are rejected on resume', async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, jsonl([message(1)]));
  const run = await f.open();
  await run.update(true);
  const path = join(f.root, 'run', 'checkpoint.json');
  const original = await readFile(path, 'utf8');
  await writeFile(path, JSON.stringify({ ...JSON.parse(original), observed: -1 }));
  await assert.rejects(f.open(), /Invalid goal run checkpoint/);
  await writeFile(path, original);
  const resultPath = join(f.root, 'run', run.view.batches[0]!.record.directory, 'result.json');
  const result = JSON.parse(await readFile(resultPath, 'utf8'));
  result.snapshot.revision = 9;
  await writeFile(resultPath, JSON.stringify(result));
  await assert.rejects(f.open(), /Invalid goal batch checkpoint/);
  assert.equal(f.model.labels.length, 1);
});

test('CLI persists model calls and the source audit accepts completed and reopened runs', async (t) => {
  const f = await fixture(t);
  const bin = join(f.root, 'bin');
  await mkdir(bin);
  await writeFile(
    join(bin, 'claude'),
    `#!/usr/bin/env node
let prompt = ''; for await (const chunk of process.stdin) prompt += chunk;
let value;
if (prompt.includes('Write \`names.json\` per \`NAMES.md\`'))
  value = '\`\`\`json\\n' + JSON.stringify({ names: { g1: 'Run task' }, results: { g1: 'Observed' } }) + '\\n\`\`\`';
else {
  const m = /\\(actions (\\d+)–(\\d+)\\)/.exec(prompt), ops = [];
  if (!prompt.includes('**g1**')) ops.push({ op: 'add', id: 'g1', parent: null, name: 'Run task', summary: 'Observed', progress: 'Observed', evidence: [{ action: 1 }] });
  for (let n = +m[1]; n <= +m[2]; n++) ops.push({ op: 'label', action: n, goal: 'g1', why: 'Action ' + n });
  value = '\`\`\`ops\\n' + ops.map((o) => JSON.stringify(o)).join('\\n') + '\\n\`\`\`';
}
process.stdout.write(JSON.stringify({is_error:false,subtype:'success',result:value,usage:{input_tokens:1,output_tokens:1,cache_read_input_tokens:0,cache_creation_input_tokens:0},modelUsage:{fixture:{}}}));
`,
    { mode: 0o755 },
  );
  const env = { ...process.env, HOME: f.root, PATH: bin + ':' + process.env.PATH };
  const execute = promisify(execFile);
  const out = join(f.root, 'session.goals.json');
  const args = [
    'packages/cli/dist/bin.js',
    'analyze-goals',
    'claude-code',
    f.file,
    '--engine',
    'cli',
    '--agent',
    'claude',
    '--model',
    'label',
    '--run-dir',
    join(f.root, 'cli'),
    '--out',
    out,
    '--batch-min',
    '8',
    '--batch-max',
    '14',
  ];
  await writeFile(f.file, jsonl([message(1)]));
  await execute(process.execPath, [...args, '--finish'], { env });
  const audit = async () =>
    JSON.parse((await execute(process.execPath, ['tooling/audit-goal-run.mjs', out])).stdout) as {
      finished: boolean;
      actions: number;
    };
  assert.equal((await audit()).finished, true);
  await appendFile(f.file, jsonl([message(2)]));
  // A one-shot run treats the log as complete.
  await execute(process.execPath, [...args, '--resume'], { env });
  const reopened = await audit();
  assert.equal(reopened.finished, true);
  assert.equal(reopened.actions, 2);
});

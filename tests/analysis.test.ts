import assert from 'node:assert/strict';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { ClaudeAdapter, type AdapterContext } from '@tracemetis/anyagent';
import { runCli } from 'tracemetis';
import { runAnalysis } from '../packages/cli/dist/analysis.js';
import { AnalysisService } from '../packages/cli/dist/analysis-service.js';
import { analysisServiceDirectory, writeService } from '../packages/cli/dist/service-file.js';
import { standardFiles, readStandards } from '../packages/cli/dist/standards.js';
import { emptyConfig, type UserConfig } from '../packages/cli/dist/config.js';
import { Workbench, type AnalysisRunner } from '../packages/cli/dist/workbench.js';
import { announceAnalysis } from '../packages/cli/dist/service.js';
import { RunReader } from '../packages/cli/dist/frames.js';
import { readPresentation } from '../packages/cli/dist/analysis-files.js';
import {
  parseActions,
  parseEvents,
  parseGoalSnapshot,
  parsePresentation,
  validateSessionView,
} from '@tracemetis/runtime';
import {
  decodeFrames,
  startAnalysisService,
  type AnalysisData,
  type AnalysisSummary,
  type HostEvent,
  type ServiceAnalysis,
} from '@tracemetis/web';

/** The data a static page embeds for its viewer. */
function embedded(html: string): { analyses: AnalysisData[] } {
  const match = /<script id="tracemetis-page" type="application\/json">(.*?)<\/script>/s.exec(html);
  assert.ok(match, 'the page embeds its data');
  return JSON.parse(match[1]!);
}

type Call = {
  phase: string;
  session: string;
  prompt: string;
  model: string;
  from?: number;
  last?: boolean;
};
const ops = (rows: object[]) =>
  '```ops\n' + rows.map((o) => JSON.stringify(o)).join('\n') + '\n```';
const fenced = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```';
function phaseOf(prompt: string) {
  if (
    prompt.includes('## 用户的第一条消息') ||
    prompt.includes('## 新出现的用户输入') ||
    prompt.includes('## First User Message') ||
    prompt.includes('## New User Input')
  )
    return 'turn';
  if (
    prompt.startsWith('程序检查发现下面这些问题，请输出改好的完整 names.json') ||
    prompt.startsWith(
      'Program checks found the issues below. Output the corrected complete `names.json`',
    )
  )
    return 'name-fix';
  if (
    prompt.startsWith('程序执行了你的操作') ||
    prompt.startsWith('The program applied your operations')
  )
    return 'fix';
  if (
    prompt.includes('按 NAMES.md 写 names.json') ||
    prompt.includes('Write `names.json` per `NAMES.md`')
  )
    return 'name';
  if (/第 \d+ 批动作（动作 \d+–\d+）|Batch \d+ \(actions \d+–\d+\)/u.test(prompt)) return 'label';
  if (prompt.includes('请保持上面草稿的') || prompt.includes('Keep [all facts')) return 'layout';
  if (prompt.includes('结合该节点的数据') || prompt.includes("Using this node's data"))
    return 'card';
  if (prompt.includes('这个节点的资料') || prompt.includes('## Material for the node'))
    return 'questions';
  return 'unknown';
}
function backend(t: TestContext) {
  const calls: Call[] = [];
  const batches = new Map<string, { from: number; to: number }>();
  let failPhase = '',
    failures = 0,
    rejects = 0;
  let intercept: ((c: AdapterContext, phase: string) => Promise<void>) | undefined;
  t.mock.method(ClaudeAdapter.prototype, 'run', async (c: AdapterContext) => {
    const phase = phaseOf(c.prompt);
    const call: Call = { phase, session: c.sessionId, prompt: c.prompt, model: c.model! };
    calls.push(call);
    await intercept?.(c, phase);
    if (failPhase === phase) {
      if (--failures <= 0) failPhase = '';
      throw new Error('fixture interrupted');
    }
    const en =
      c.prompt.includes('Batch ') ||
      c.prompt.includes('## First User Message') ||
      c.prompt.includes('## New User Input') ||
      c.prompt.includes('Write `names.json`') ||
      c.prompt.includes('Program checks found') ||
      c.prompt.includes('The program applied your operations') ||
      c.prompt.includes('## Material for the node') ||
      c.prompt.includes("Using this node's data") ||
      c.prompt.includes('Keep [all facts');
    let output: string;
    if (phase === 'turn')
      output = JSON.stringify(
        c.prompt.includes('## 用户的第一条消息') || c.prompt.includes('## First User Message')
          ? { name: en ? 'Complete task' : '完成任务' }
          : { decision: 'existing', continue: true, why: en ? 'Same task' : '同一任务' },
      );
    else if (phase === 'label') {
      const m = /第 \d+ 批动作（动作 (\d+)–(\d+)）|Batch \d+ \(actions (\d+)–(\d+)\)/u.exec(
        c.prompt,
      )!;
      const from = Number(m[1] ?? m[3]),
        to = Number(m[2] ?? m[4]),
        last = c.prompt.includes('这是最后一批') || c.prompt.includes('This is the final batch');
      call.from = from;
      call.last = last;
      batches.set(c.sessionId, { from, to });
      const rows: object[] = [];
      if (!c.prompt.includes('**g1**'))
        rows.push({
          op: 'add',
          id: 'g1',
          parent: null,
          name: en ? 'Complete task' : '完成任务',
          summary: '',
          progress: en ? 'Started' : '开始',
          evidence: [{ action: from }],
        });
      for (let n = from; n <= to; n++)
        rows.push({
          op: 'label',
          action: n,
          goal: rejects > 0 && n === from ? 'g9' : 'g1',
          why: (en ? 'Action ' : '动作 ') + n,
        });
      rejects--;
      rows.push({
        op: 'set',
        id: 'g1',
        progress: en ? 'Observed' : '已观察',
        ...(last ? { summary: en ? 'Task complete' : '任务完成' } : {}),
      });
      output = ops(rows);
    } else if (phase === 'fix') {
      const batch = batches.get(c.sessionId)!;
      output = ops([
        { op: 'label', action: batch.from, goal: 'g1', why: en ? 'Added label' : '补上归属' },
      ]);
    } else if (phase === 'name' || phase === 'name-fix') {
      const ids = [...new Set([...c.prompt.matchAll(/\*\*(g\d+)\*\*/gu)].map((x) => x[1]!))];
      output = fenced({
        names: Object.fromEntries(ids.map((id) => [id, en ? 'Complete task' : '完成任务'])),
        results: Object.fromEntries(ids.map((id) => [id, en ? 'Task complete' : '任务完成'])),
      });
    } else if (phase === 'questions')
      output = en ? '## Task outcome\n\nWhat was achieved?' : '## 任务结果\n\n做成了什么？';
    else if (phase === 'card')
      output = en
        ? '## Task outcome\n\n- Artifact: Task complete'
        : '## 任务结果\n\n- 产物：任务完成';
    else if (phase === 'layout')
      output = en
        ? '<card>\n> Task complete\n\n- **Artifact**: Task complete\n</card>'
        : '<card>\n> 任务完成\n\n- **产物**：任务完成\n</card>';
    else throw new Error('Unexpected prompt: ' + c.prompt.slice(0, 200));
    return { output, usage: { inputTokens: 2, outputTokens: 3 }, reportedModel: c.model };
  });
  return {
    calls,
    fail: (phase: string, count = 1) => {
      failPhase = phase;
      failures = count;
    },
    reject: (count = 1) => {
      rejects = count;
    },
    intercept: (callback: typeof intercept) => {
      intercept = callback;
    },
  };
}
const message = (i: number) => ({
  sessionId: 'pipeline',
  uuid: 'm' + i,
  type: 'assistant',
  message: { content: [{ type: 'text', text: 'Step ' + i }] },
});
const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const json = async (path: string) => JSON.parse(await readFile(path, 'utf8'));
const jsonLines = async (path: string) =>
  (await readFile(path, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown);
/** The short fixture logs keep several batches with the earlier 8–14 limits. */
const smallBatches = ['--batch-min', '8', '--batch-max', '14'];
async function fixture(t: TestContext, format = 'claude-code', count = 17) {
  const root = await mkdtemp(join(tmpdir(), 'tracemetis-analysis-'));
  // Services over the fixture close before it is removed.
  const closing: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const close of closing.reverse()) await close();
    await rm(root, { recursive: true, force: true });
  });
  const input = join(root, 'trace.jsonl'),
    out = join(root, 'output');
  const rows =
    format === 'claude-code'
      ? Array.from({ length: count }, (_, i) => message(i))
      : [
          { type: 'session_meta', payload: { id: 'pipeline-codex' } },
          ...Array.from({ length: count }, (_, i) => ({
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'assistant',
              id: 'm' + i,
              content: [{ type: 'output_text', text: 'Step ' + i }],
            },
          })),
        ];
  await writeFile(input, jsonl(rows));
  const model = backend(t),
    configuration: UserConfig = {
      ...emptyConfig(),
      details: 'all',
      agent: { client: 'claude', model: 'fixture-label' },
    };
  const args = [
    format,
    input,
    '--out',
    out,
    '--present-model',
    'fixture-present',
    '--state-dir',
    join(root, 'private-agents'),
    '--concurrency',
    '1',
    ...smallBatches,
  ];
  let stderr = '',
    stdout = '';
  const output = {
    stdout: (s: string) => {
      stdout += s;
    },
    stderr: (s: string) => {
      stderr += s;
    },
  };
  const run = (extra: string[] = [], signal?: AbortSignal) =>
    runAnalysis([...args, ...extra], output, { configuration, ...(signal ? { signal } : {}) });
  return {
    root,
    closing,
    input,
    out,
    args,
    model,
    configuration,
    output,
    run,
    errors: () => stderr,
    result: () => stdout,
  };
}
for (const format of ['claude-code', 'codex'])
  test(`${format}: raw log to checked incremental tree, three-turn cards and offline HTML`, async (t) => {
    const f = await fixture(t, format);
    f.model.reject();
    assert.equal(await f.run(), 0, f.errors());
    const labels = f.model.calls.filter((c) => c.phase === 'label'),
      fixes = f.model.calls.filter((c) => c.phase === 'fix'),
      names = f.model.calls.filter((c) => c.phase === 'name');
    assert.deepEqual(
      labels.map((c) => c.from),
      [1, 9, 17],
    );
    assert.deepEqual(
      fixes.map((c) => c.session),
      [labels[0]!.session],
      'the fix round continued the labeler',
    );
    assert.ok(names.length >= 1 && names[0]!.prompt.includes('**g1**'), 'new boxes are named');
    assert.ok(names.every((c) => labels.every((l) => l.session !== c.session)));
    assert.equal(labels.at(-1)!.last, true);
    assert.equal(f.model.calls.at(-1)!.phase, 'layout');
    const details = f.model.calls.filter((c) => ['questions', 'card', 'layout'].includes(c.phase));
    assert.deepEqual(
      details.map((c) => c.phase),
      ['questions', 'card', 'layout'],
    );
    assert.equal(new Set(details.map((c) => c.session)).size, 1);
    const snapshot = parseGoalSnapshot(await json(join(f.out, 'session.goals.json')));
    const presentation = parsePresentation(
      await json(join(f.out, 'session.presentation.json')),
      snapshot,
    );
    const actions = parseActions(
      (await readFile(join(f.out, 'session.actions.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((s) => JSON.parse(s)),
    );
    const events = parseEvents(
      (await readFile(join(f.out, 'session.events.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((s) => JSON.parse(s)),
    );
    validateSessionView({ sessionId: snapshot.sessionId, snapshot, presentation, actions, events });
    assert.equal(actions.length, 17);
    assert.equal(snapshot.revision, 3);
    const html = await readFile(join(f.out, 'session.html'), 'utf8');
    assert.ok(html.includes('Artifact'));
    assert.ok(html.includes('assistant-message'));
    // The page replays the three committed batches and ends at the final tree.
    const [analysis] = embedded(html).analyses;
    assert.equal(analysis!.actions.length, 17);
    const frames = decodeFrames(analysis!.frames);
    assert.deepEqual(
      frames.map((frame) => [frame.revision, frame.actions.from, frame.actions.to]),
      [
        [1, 1, 8],
        [2, 9, 16],
        [3, 17, 17],
      ],
    );
    assert.deepEqual(frames.at(-1)!.snapshot, snapshot);
    assert.equal(frames.at(-1)!.labels[snapshot.goals[0]!.id]!.title, 'Complete task');
    assert.equal((await json(join(f.out, 'analysis.state.json'))).status, 'complete');
    const report = JSON.parse(f.result());
    assert.equal(report.cards, 1);
    assert.equal(report.batches, 3);
    const before = f.model.calls.length;
    await writeFile(join(f.out, 'session.html'), 'damaged derived output');
    assert.equal(await f.run(['--resume']), 0, f.errors());
    assert.equal(f.model.calls.length, before);
    assert.equal(await readFile(join(f.out, 'session.html'), 'utf8'), html);
    assert.ok(!(await readdir(f.out)).includes('.running'));
  });

test('an interrupted presentation resumes without repeating goal analysis or naming', async (t) => {
  const f = await fixture(t);
  // The only card fails its attempt and its retry.
  f.model.fail('card', 2);
  assert.equal(await f.run(), 1);
  const stopped = await json(join(f.out, 'analysis.state.json'));
  assert.equal(stopped.phase, 'presentation');
  assert.match(
    stopped.error,
    /^Presentation failed: 1 of \d+ detail cards failed, first n\d+: claude SDK run failed .*\. See presentation\/ and use --resume\.$/s,
    'the error names the failed card and its cause',
  );
  await assert.rejects(readFile(join(f.out, 'session.html')), /ENOENT/);
  // The web service already shows the cards accepted before the failure.
  const snapshot = parseGoalSnapshot(await json(join(f.out, 'session.goals.json')));
  const input = {
    actions: parseActions(await jsonLines(join(f.out, 'session.actions.jsonl'))),
    events: parseEvents(await jsonLines(join(f.out, 'session.events.jsonl'))),
  };
  const partial = await readPresentation(f.out, snapshot, input);
  const failed = snapshot.goals[0]!.id;
  // A card that failed every attempt is not being written; asking for it again retries it.
  assert.deepEqual([partial.pending, partial.skipped], [[], [failed]]);
  for (const node of partial.presentation!.nodes)
    assert.equal(node.sections.length > 0, node.target.id !== failed, node.target.id);
  const before = f.model.calls.length;
  assert.equal(await f.run(['--resume']), 0, f.errors());
  const finished = await readPresentation(f.out, snapshot, input);
  assert.deepEqual(finished.pending, []);
  assert.ok(finished.presentation!.nodes.every((n) => n.sections.length > 0));
  assert.deepEqual(
    f.model.calls.slice(before).map((c) => c.phase),
    ['questions', 'card', 'layout'],
  );
  assert.equal((await json(join(f.out, 'presentation/nodes/n1/accepted.json'))).attempt, 3);
  assert.ok((await readdir(join(f.out, 'presentation/nodes/n1'))).includes('attempt-001'));
});
test('a card skipped after its retries shows as missing, not as still being written', async (t) => {
  const f = await fixture(t);
  assert.equal(await f.run(), 0, f.errors());
  const snapshot = parseGoalSnapshot(await json(join(f.out, 'session.goals.json')));
  const input = {
    actions: parseActions(await jsonLines(join(f.out, 'session.actions.jsonl'))),
    events: parseEvents(await jsonLines(join(f.out, 'session.events.jsonl'))),
  };
  const id = snapshot.goals[0]!.id;
  // The finished presentation of a run whose only card failed every attempt and was skipped.
  const path = join(f.out, 'session.presentation.json');
  const saved = await json(path);
  await writeFile(
    path,
    JSON.stringify({
      ...saved,
      nodes: saved.nodes.map((n: { target: { id: string } }) =>
        n.target.id === id ? { ...n, sections: [] } : n,
      ),
    }),
  );
  await rm(join(f.out, 'presentation/nodes/n1/accepted.json'));
  const report = join(f.out, 'presentation/nodes/report.json');
  const run = await json(report);
  await writeFile(
    report,
    JSON.stringify({ ...run, errors: [{ id: 'n1', target: id, attempts: 2, message: 'cut off' }] }),
  );
  const shown = await readPresentation(f.out, snapshot, input);
  assert.deepEqual(shown.pending, []);
  assert.deepEqual(shown.skipped, [id]);
  // A later run that writes the card again starts a fresh report, so the card is pending.
  await writeFile(report, JSON.stringify({ ...run, errors: [] }));
  assert.deepEqual((await readPresentation(f.out, snapshot, input)).pending, [id]);
});
test('a presentation that runs out of its configured budget finishes on resume with a larger one', async (t) => {
  const f = await fixture(t);
  // One card takes three calls: questions, card and layout.
  f.configuration.budgets.presentation = { maxModelCalls: 2 };
  assert.equal(await f.run(), 1);
  assert.match(
    f.errors(),
    /Presentation failed: This analysis run used up its presentation token budget \(2 model calls\)\. .*resume the analysis to continue with a fresh budget/,
  );
  assert.match(
    (await json(join(f.out, 'analysis.state.json'))).error,
    /used up its presentation token budget/,
  );
  const report = await json(join(f.out, 'presentation/nodes/report.json'));
  assert.deepEqual(report.errors, [], 'a spent budget skips no card; they wait for the resume');
  assert.deepEqual(
    f.model.calls.filter((c) => c.phase !== 'label' && c.phase !== 'name').map((c) => c.phase),
    ['questions', 'card'],
  );
  delete f.configuration.budgets.presentation;
  assert.equal(await f.run(['--resume']), 0, f.errors());
  await readFile(join(f.out, 'session.html'));
});
test('interrupted goal labeling retains earlier accepted batches and resumes the pipeline', async (t) => {
  const f = await fixture(t),
    abort = new AbortController();
  f.model.intercept(async (c, phase) => {
    if (phase === 'label' && (c.prompt.includes('（动作 9–') || c.prompt.includes('(actions 9–'))) {
      setImmediate(() => abort.abort());
      await new Promise<void>((resolve) =>
        c.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
    }
  });
  assert.equal(await f.run([], abort.signal), 130);
  f.model.intercept(undefined);
  assert.equal((await json(join(f.out, 'goals/checkpoint.json'))).records.length, 1);
  assert.equal(
    f.model.calls.some((c) => c.phase === 'questions'),
    false,
  );
  const before = f.model.calls.length;
  assert.equal(await f.run(['--resume']), 0, f.errors());
  assert.deepEqual(
    f.model.calls
      .slice(before)
      .filter((c) => c.phase === 'label')
      .map((c) => c.from),
    [9, 17],
  );
});
test('a final batch left with issues is presented with them and not relabeled', async (t) => {
  const f = await fixture(t, 'claude-code', 1);
  f.model.reject(1);
  assert.equal(await f.run(['--rounds', '1']), 0, f.errors());
  assert.deepEqual(f.model.calls.filter((c) => c.phase === 'label').length, 1);
  const check = await json(join(f.out, 'session.goals.check.json'));
  assert.equal(check.accepted, false);
  assert.ok(check.batches.at(-1).issues.length > 0);
  assert.match(f.errors(), /issues left/);
  await readFile(join(f.out, 'session.html'));
  assert.equal((await json(join(f.out, 'analysis.state.json'))).status, 'complete');
  const before = f.model.calls.length;
  assert.equal(await f.run(['--resume', '--rounds', '1']), 0, f.errors());
  assert.equal(f.model.calls.length, before);
});
test('cancellation propagates into AnyAgent and releases both pipeline and stage locks', async (t) => {
  const f = await fixture(t, 'claude-code', 1),
    abort = new AbortController();
  f.model.intercept(async (c, phase) => {
    if (phase === 'card') {
      setImmediate(() => abort.abort());
      await new Promise<void>((resolve) =>
        c.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
    }
  });
  const listeners = process.listenerCount('SIGINT');
  assert.equal(await f.run([], abort.signal), 130);
  assert.equal(process.listenerCount('SIGINT'), listeners);
  assert.equal((await json(join(f.out, 'analysis.state.json'))).status, 'cancelled');
  assert.ok(!(await readdir(f.out)).includes('.running'));
  assert.ok(!(await readdir(join(f.out, 'presentation'))).includes('.running'));
  f.model.intercept(undefined);
  assert.equal(await f.run(['--resume']), 0, f.errors());
});
test('resume rejects changed sources, archived evidence and model settings before new calls', async (t) => {
  const f = await fixture(t, 'claude-code', 1);
  assert.equal(await f.run(), 0, f.errors());
  const before = f.model.calls.length,
    raw = await readFile(f.input, 'utf8');
  await writeFile(f.input, raw.replace('Step', 'Edit'));
  assert.equal(await f.run(['--resume']), 1);
  await writeFile(f.input, raw);
  assert.equal(await f.run(['--resume', '--present-model', 'different']), 1);
  assert.equal((await json(join(f.out, 'analysis.state.json'))).status, 'complete');
  await writeFile(join(f.out, 'inputs/session.jsonl'), raw + '\n');
  assert.equal(await f.run(['--resume']), 1);
  assert.equal(f.model.calls.length, before);
  assert.equal((await json(join(f.out, 'analysis.state.json'))).status, 'complete');
});
test('resuming a complete analysis after its log grew analyzes only the new actions', async (t) => {
  const f = await fixture(t);
  assert.equal(await f.run(), 0, f.errors());
  const copy = join(f.out, 'inputs/session.jsonl');
  const inode = (await stat(copy)).ino,
    labels = f.model.calls.filter((c) => c.phase === 'label').length,
    before = f.model.calls.length;
  // The last line is still being written: it waits for the next resume.
  await appendFile(f.input, jsonl([message(17), message(18)]) + '{"sessionId":');
  assert.equal(await f.run(['--resume']), 0, f.errors());
  const added = f.model.calls.slice(before);
  assert.deepEqual(
    added.filter((c) => c.phase === 'label').map((c) => c.from),
    [18],
    'only the new actions are labeled; earlier batches are kept',
  );
  assert.equal(f.model.calls.filter((c) => c.phase === 'label').length, labels + 1);
  assert.equal((await stat(copy)).ino, inode, 'the copy grows in place');
  const report = await json(join(f.out, 'analysis.report.json'));
  assert.equal(report.actions, 19);
  assert.ok(
    added.some((c) => c.phase === 'card'),
    'the changed card is written again',
  );
  const superseded = await readdir(join(f.out, 'presentation', 'nodes', 'n1', 'superseded'));
  assert.deepEqual(superseded, ['001']);
  assert.equal((await json(join(f.out, 'analysis.state.json'))).status, 'complete');
  const html = await readFile(join(f.out, 'session.html'), 'utf8');
  assert.equal(embedded(html).analyses[0]!.actions.length, 19);
});
test('an analysis without detail cards writes those asked for later and rewrites them when their block changes', async (t) => {
  const f = await fixture(t, 'claude-code', 9);
  delete f.configuration.details;
  assert.equal(await f.run(), 0, f.errors());
  const cardCalls = () =>
    f.model.calls.filter((c) => ['questions', 'card', 'layout'].includes(c.phase)).length;
  const labelCalls = () => f.model.calls.filter((c) => c.phase === 'label').length;
  assert.equal(cardCalls(), 0, 'an analysis starts without cards by default');
  const manifestPath = join(f.out, 'analysis.manifest.json');
  assert.deepEqual((await json(manifestPath)).details, []);
  assert.equal((await json(join(f.out, 'analysis.report.json'))).cards, 0);
  await readFile(join(f.out, 'session.html'));
  const read = async () => {
    const snapshot = parseGoalSnapshot(await json(join(f.out, 'session.goals.json')));
    return readPresentation(f.out, snapshot, {
      actions: parseActions(await jsonLines(join(f.out, 'session.actions.jsonl'))),
      events: parseEvents(await jsonLines(join(f.out, 'session.events.jsonl'))),
    });
  };
  const first = await read();
  const g1 = first.presentation!.nodes[0]!.target.id;
  assert.deepEqual([first.pending, first.skipped], [[], [g1]]);

  // One block's card is written without reading what the log gained meanwhile.
  await appendFile(f.input, jsonl([message(9)]));
  const labels = labelCalls();
  assert.equal(await f.run(['--details-only', '--details', 'g1']), 2, 'only with --resume');
  assert.equal(await f.run(['--resume', '--details-only', '--details', 'g1']), 0, f.errors());
  assert.equal(labelCalls(), labels);
  assert.equal(cardCalls(), 3);
  assert.deepEqual((await json(manifestPath)).details, ['g1']);
  const asked = await read();
  assert.deepEqual([asked.pending, asked.skipped], [[], []]);
  assert.ok(asked.presentation!.nodes[0]!.sections.length > 0);
  assert.equal((await json(join(f.out, 'analysis.report.json'))).actions, 9);
  assert.equal((await json(join(f.out, 'analysis.state.json'))).status, 'complete');

  // Continuing writes again the card of the block that changed, and only that.
  assert.equal(await f.run(['--resume']), 0, f.errors());
  assert.equal(labelCalls(), labels + 1);
  assert.equal(cardCalls(), 6, 'the changed card is written again');
  assert.deepEqual((await read()).skipped, []);
  assert.equal((await json(join(f.out, 'analysis.report.json'))).actions, 10);
  const before = cardCalls();
  assert.equal(await f.run(['--resume', '--details-only', '--details', 'all']), 0, f.errors());
  assert.equal(cardCalls(), before, 'a current card is reused');
  assert.equal((await json(manifestPath)).details, 'all');
  const said = f.errors().length;
  assert.equal(await f.run(['--resume', '--details-only', '--details', 'g1']), 0, f.errors());
  assert.match(
    f.errors().slice(said),
    /detail cards of one block/,
    'asking for one card writes that one only, also when every card is asked for',
  );
  assert.equal((await json(manifestPath)).details, 'all');

  assert.equal(await f.run(['--resume', '--no-details']), 1);
  assert.match(f.errors(), /--no-details applies when an analysis starts/);
});
test('analyses are written in English by default or in the chosen language, which a resume keeps', async (t) => {
  const english = await fixture(t, 'claude-code', 9);
  assert.equal(await english.run(), 0, english.errors());
  assert.equal((await json(join(english.out, 'analysis.manifest.json'))).language, 'en');
  assert.match(
    await readFile(join(english.out, 'goals', 'system.md'), 'utf8'),
    /Output language: English/,
  );
  const names = english.model.calls.find((c) => c.phase === 'name')!;
  assert.match(names.prompt, /Names: 2–4 words, at most 24 characters/);
  const cards = await json(join(english.out, 'session.presentation.json'));
  assert.equal(cards.locale, 'en');
  const questions = english.model.calls.find((c) => c.phase === 'questions')!.prompt;
  assert.match(questions, /^## Material for the node/);
  assert.match(questions, /For the node “[^”]+”, which questions/);
  assert.equal(cards.nodes[0].sections[0].blocks[0].kind, 'markdown');

  const chinese = await fixture(t, 'claude-code', 9);
  assert.equal(await chinese.run(['--language', 'zh']), 0, chinese.errors());
  assert.doesNotMatch(
    await readFile(join(chinese.out, 'goals', 'system.md'), 'utf8'),
    /Output language/,
  );
  const zh = await json(join(chinese.out, 'session.presentation.json'));
  assert.equal(zh.locale, 'zh-CN');
  assert.match(
    chinese.model.calls.find((c) => c.phase === 'questions')!.prompt,
    /^## 「[^」]+」这个节点的资料/,
  );

  const manifestPath = join(chinese.out, 'analysis.manifest.json');
  const recorded = await readFile(manifestPath, 'utf8');
  const manifest = JSON.parse(recorded);
  delete manifest.language;
  await writeFile(manifestPath, JSON.stringify(manifest));
  await appendFile(chinese.input, jsonl(Array.from({ length: 4 }, (_, i) => message(9 + i))));
  assert.equal(await chinese.run(['--resume']), 1);
  assert.match(chinese.errors(), /before analyses recorded their language/);
  await writeFile(manifestPath, recorded);
  assert.equal(await chinese.run(['--resume']), 0, chinese.errors());
  assert.equal(
    (await json(join(chinese.out, 'session.presentation.json'))).locale,
    'zh-CN',
    'the resumed analysis stays Chinese',
  );
  const before = chinese.model.calls.length;
  assert.equal(await chinese.run(['--resume', '--language', 'en']), 1);
  assert.match(chinese.errors(), /differ from the saved analysis/);
  assert.equal(chinese.model.calls.length, before);
});

test('system defaults flow through all stages and resume without injecting model overrides', async (t) => {
  const f = await fixture(t);
  delete f.configuration.agent.model;
  const modelFlag = f.args.indexOf('--present-model');
  f.args.splice(modelFlag, 2);
  // A provider is inert until a stage selects it.
  f.configuration.providers.unused = {
    protocol: 'anthropic-compatible',
    baseURL: 'https://fixture.invalid',
    apiKey: 'test-key',
  };
  f.model.intercept(async (c) => {
    assert.equal(c.model, undefined);
    assert.equal(c.llm, undefined);
  });
  assert.equal(await f.run(), 0, f.errors());
  const manifest = JSON.parse(await readFile(join(f.out, 'analysis.manifest.json'), 'utf8'));
  for (const stage of ['label', 'organize', 'name', 'present']) {
    assert.equal(manifest.agents[stage].client, 'claude');
    assert.equal(manifest.agents[stage].model, undefined);
    assert.equal(manifest.agents[stage].service, undefined);
  }
  assert.deepEqual(
    new Set(f.model.calls.map((c) => c.phase)),
    new Set(['label', 'name', 'questions', 'card', 'layout']),
  );
  const before = f.model.calls.length;
  assert.equal(await f.run(['--resume']), 0, f.errors());
  assert.equal(f.model.calls.length, before);
  f.configuration.stages.name = { model: 'new-override' };
  assert.equal(await f.run(['--resume']), 1);
  assert.equal(f.model.calls.length, before);
  delete f.configuration.stages.name;
  const manifestPath = join(f.out, 'analysis.manifest.json');
  await writeFile(manifestPath, JSON.stringify({ ...manifest, version: 3 }));
  assert.equal(await f.run(['--resume']), 1);
  assert.match(f.errors(), /Analyses made before manifest version 4 cannot be resumed/);
  assert.equal(f.model.calls.length, before);
});

test('preflight rejects incomplete presentation configuration and existing output directories', async (t) => {
  const f = await fixture(t);
  f.configuration.stages.organize = { provider: 'missing', model: 'x' };
  assert.equal(await f.run(), 1);
  assert.match(f.errors(), /Unknown model provider missing/);
  delete f.configuration.stages.organize;
  assert.equal(f.model.calls.length, 0);
  await assert.rejects(readdir(f.out), /ENOENT/);
  assert.equal(await f.run(['--concurrency', '0']), 1);
  assert.equal(f.model.calls.length, 0);
  f.configuration.providers.incompatible = {
    protocol: 'anthropic-compatible',
    baseURL: 'https://fixture.invalid',
    apiKey: 'test-key',
  };
  assert.equal(
    await f.run([
      '--label-agent',
      'codex',
      '--label-provider',
      'incompatible',
      '--label-model',
      'x',
    ]),
    1,
  );
  assert.equal(f.model.calls.length, 0);
  assert.match(f.errors(), /not compatible with codex/);
  assert.equal(await f.run(), 0, f.errors());
  const before = f.model.calls.length;
  assert.equal(await f.run(), 1);
  assert.equal(f.model.calls.length, before);
});
test('the complete command is registered and bundles the English goal standards by default', async () => {
  let output = '';
  assert.equal(
    await runCli(['analyze', '--help'], 'test', {
      stdout: (s) => {
        output += s;
      },
      stderr() {},
    }),
    0,
  );
  assert.match(output, /three|completed log/);
  const bundled = await readStandards();
  for (const name of standardFiles)
    assert.equal(bundled[name], await readFile(resolve('packages/cli/standards/en', name), 'utf8'));
});
test('saved providers and models are applied per stage without recording credentials in shared artifacts', async (t) => {
  const f = await fixture(t, 'claude-code', 1),
    secret = 'fixture-service-key-only';
  f.configuration.providers.team = {
    protocol: 'anthropic-compatible',
    baseURL: 'https://fixture.invalid',
    apiKey: secret,
  };
  f.configuration.agent = {
    client: 'claude',
    provider: 'team',
    model: 'service-default',
    effort: 'medium',
  };
  assert.equal(await f.run(), 0, f.errors());
  const manifest = await json(join(f.out, 'analysis.manifest.json'));
  assert.deepEqual(manifest.agents.label, {
    client: 'claude',
    model: 'service-default',
    effort: 'medium',
    provider: 'team',
    service: 'team',
  });
  // A model flag without a provider runs on the agent's own login; the effort still applies.
  assert.deepEqual(manifest.agents.present, {
    client: 'claude',
    model: 'fixture-present',
    effort: 'medium',
  });
  const summary = await json(join(f.out, 'session.goals.state.json'));
  assert.equal(summary.agents.label.provider, 'team');
  const scan = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await scan(path);
      else assert.ok(!(await readFile(path, 'utf8')).includes(secret), path);
    }
  };
  await scan(f.out);
  const before = f.model.calls.length;
  f.configuration.providers.team.baseURL = 'https://changed.invalid';
  assert.equal(await f.run(['--resume']), 1);
  assert.equal(f.model.calls.length, before);
});
test('a complete run reads lines appended to its log while it runs; materials stay fixed', async (t) => {
  const f = await fixture(t, 'claude-code', 1),
    material = join(f.root, 'brief.md');
  await writeFile(material, 'Original brief');
  const raw = await readFile(f.input, 'utf8');
  let changed = false;
  f.model.intercept(async (_c, phase) => {
    if (phase === 'label' && !changed) {
      changed = true;
      await writeFile(f.input, raw + jsonl([message(99)]));
      await writeFile(material, 'Later brief');
    }
  });
  assert.equal(await f.run(['--material', material]), 0, f.errors());
  assert.equal((await json(join(f.out, 'analysis.report.json'))).actions, 2);
  assert.equal(
    await readFile(join(f.out, 'inputs/session.jsonl'), 'utf8'),
    await readFile(f.input, 'utf8'),
  );
  assert.equal(await readFile(join(f.out, 'inputs/materials/brief.md'), 'utf8'), 'Original brief');
  assert.ok(f.model.calls.find((c) => c.phase === 'label')!.prompt.includes('Original brief'));
  assert.ok(!f.model.calls.some((c) => c.prompt.includes('Later brief')));
});
test('active analyses reject a competing writer without disturbing the owning run', async (t) => {
  const f = await fixture(t, 'claude-code', 1);
  let attempted = false;
  f.model.intercept(async (_c, phase) => {
    if (phase === 'label' && !attempted) {
      attempted = true;
      assert.equal(await f.run(['--resume']), 1);
    }
  });
  assert.equal(await f.run(), 0, f.errors());
  assert.match(f.errors(), /Analysis is locked/);
  assert.equal((await json(join(f.out, 'analysis.state.json'))).status, 'complete');
});
for (const invalid of ['empty', 'partial', 'multiple sessions'])
  test(`${invalid} input produces no complete webpage`, async (t) => {
    const f = await fixture(t, 'claude-code', 1);
    await writeFile(
      f.input,
      invalid === 'empty'
        ? ''
        : invalid === 'partial'
          ? '{"sessionId":'
          : jsonl([message(1), { ...message(2), sessionId: 'other' }]),
    );
    assert.equal(await f.run(), 1);
    assert.equal(f.model.calls.length, 0);
    await assert.rejects(readFile(join(f.out, 'session.html')), /ENOENT/);
  });
/** A Claude Code log of user turns, each followed by alternating tool calls and replies. */
function longLog(turns: number, steps: number) {
  const rows: unknown[] = [];
  const row = (uuid: string, type: string, content: unknown) =>
    rows.push({ sessionId: 'pipeline', uuid, type, message: { content } });
  for (let u = 0; u < turns; u++) {
    row(`u${u}`, 'user', `Task part ${u}`);
    for (let s = 0; s < steps; s++) {
      const id = `t${u}-${s}`;
      const call =
        s % 2
          ? { name: 'Bash', input: { command: 'npm test' } }
          : { name: 'Read', input: { file_path: `src/${s}.ts` } };
      row(id + 'c', 'assistant', [{ type: 'tool_use', id, ...call }]);
      row(id + 'r', 'user', [{ type: 'tool_result', tool_use_id: id, content: 'ok' }]);
      row(id + 's', 'assistant', [{ type: 'text', text: `Step ${s} done` }]);
    }
  }
  return rows;
}
test('a long log with two user turns replays through the complete pipeline with a scripted SDK adapter', async (t) => {
  const f = await fixture(t);
  await writeFile(f.input, jsonl(longLog(2, 30)));
  assert.equal(await f.run(), 0, f.errors());
  const report = await json(join(f.out, 'analysis.report.json'));
  assert.equal(report.actions, 122);
  assert.ok(report.batches >= 9, 'the 8–14 action limits split the log into many batches');
  const count = (phase: string) => f.model.calls.filter((c) => c.phase === phase).length;
  assert.equal(count('label'), report.batches);
  assert.ok(count('name') >= 1);
  assert.equal(count('fix'), 0);
  assert.equal(count('turn'), 2, 'every user message gets one turn decision');
  assert.equal(f.model.calls.length, report.batches + count('name') + count('turn') + 3);
});

async function until<T>(
  probe: () => Promise<T | undefined | false>,
  what: string,
  context: () => Promise<string> = async () => '',
  ms = 30_000,
) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}\n${await context()}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A service over a temporary work directory; agent state stays inside the fixture. */
async function service(f: Awaited<ReturnType<typeof fixture>>) {
  const configPath = join(f.root, 'config.json');
  await writeFile(
    configPath,
    JSON.stringify({
      agent: { client: 'claude', model: 'fixture-label' },
    }),
  );
  const runner: AnalysisRunner = (args, output, host) =>
    runAnalysis(
      [
        ...args,
        '--present-model',
        'fixture-present',
        '--state-dir',
        join(f.root, 'private-agents'),
        ...smallBatches,
        ...(args.includes('--watch') ? ['--poll-ms', '30'] : []),
      ],
      output,
      host,
    );
  const workbench = await Workbench.open({
    workDirectory: join(f.root, 'work'),
    configPath,
    version: 'test',
    mode: 'service',
    pollMs: 30,
    follow: { pollMs: 60, quietMs: 0 },
    runAnalysis: runner,
  });
  f.closing.push(() => workbench.close());
  const events: HostEvent[] = [];
  workbench.subscribe((event) => events.push(event));
  await workbench.setConsent(true);
  const summary = async (id: string) => (await workbench.analyses()).find((a) => a.id === id)!;
  return { workbench, events, summary };
}

test('the service analyzes a selected session and commits its tree batch by batch', async (t) => {
  const f = await fixture(t);
  // Slow batches down so the service sees each commit before the next one.
  f.model.intercept(async (_c, phase) => {
    if (phase === 'label') await new Promise((r) => setTimeout(r, 120));
  });
  const { workbench, events, summary } = await service(f);
  const entry = await workbench.importSession(f.input);
  const [started] = await workbench.startAnalyses({ sessions: [entry.id] });
  assert.equal(started!.mode, 'complete');
  await assert.rejects(workbench.startAnalyses({ sessions: [entry.id] }), /already being analyzed/);
  const seen: number[] = [];
  workbench.subscribe((event) => {
    if (event.type === 'analysis' && event.id === started!.id)
      void workbench.analysis(started!.id).then((s) => seen.push(s.frames.length));
  });
  const done = await until(async () => {
    const s = await summary(started!.id);
    return ['complete', 'failed'].includes(s.state) && s;
  }, 'the analysis to complete');
  assert.equal(done.state, 'complete', (await workbench.log(started!.id)).join('\n'));
  assert.equal(done.batches, 3);
  assert.equal(done.analyzedActions, 17);
  assert.ok(done.page?.endsWith('session.html'));
  assert.ok(
    seen.some((n) => n > 0 && n < 3),
    'a partial tree was visible: ' + seen,
  );
  await until(async () => events.some((e) => e.type === 'analyses'), 'the list update');

  const snapshot = await workbench.analysis(started!.id);
  assert.equal(snapshot.frames.length, 3);
  assert.equal(snapshot.actions.length, 17);
  assert.ok(snapshot.presentation, 'detail cards are served once written');
  const detail = await workbench.actionDetail(started!.id, 1);
  assert.deepEqual(
    detail.events.map((e) => e.id),
    detail.action.eventIds,
  );
  const page = await workbench.exportPage(started!.id);
  assert.match(page.html, /id="tracemetis-page"/);
  assert.ok((await workbench.log(started!.id))[0]!.startsWith('$ tracemetis analyze'));
  assert.deepEqual((await workbench.sessions())[0]!.analyses, [started!.id]);
  await assert.rejects(workbench.control(started!.id, 'resume'), /complete/);

  // A batch directory without a commit yet is the batch in flight.
  const reader = new RunReader(join(done.directory, 'goals'));
  assert.equal(await reader.analyzing(), undefined);
  const pending = join(done.directory, 'goals', 'batch-04-0000');
  await mkdir(pending);
  assert.equal(await reader.analyzing(), null, 'its input is not written yet');
  await writeFile(
    join(pending, 'input.json'),
    JSON.stringify({
      events: [],
      actions: Array.from({ length: 20 }, (_, i) => ({ id: 'x' + i })),
    }),
  );
  assert.deepEqual(await reader.analyzing(), { from: 18, to: 20 });

  // An ended analysis does not block another, separate one.
  await assert.rejects(
    workbench.startAnalyses({ sessions: [entry.id, entry.id] }),
    /more than once/,
  );
  const [again] = await workbench.startAnalyses({ sessions: [entry.id] });
  assert.notEqual(again!.id, started!.id);
  assert.equal(again!.session, entry.id);
  await until(
    async () => (await summary(again!.id)).state === 'complete' && true,
    'the second analysis to complete',
  );
  assert.deepEqual((await workbench.sessions())[0]!.analyses, [again!.id, started!.id]);

  // Renaming the session in its agent renames its analyses on the next read of the log.
  const seenEvents = events.length;
  await appendFile(
    f.input,
    JSON.stringify({ type: 'custom-title', customTitle: 'Renamed work', sessionId: 's' }) + '\n',
  );
  await workbench.importSession(f.input);
  assert.deepEqual(
    (await workbench.analyses()).map((a) => a.title),
    ['Renamed work', 'Renamed work'],
  );
  assert.ok(events.slice(seenEvents).some((e) => e.type === 'analysis' && e.id === started!.id));
});

test('the service writes the detail card of one block of an analysis started without them', async (t) => {
  const f = await fixture(t, 'claude-code', 9);
  const { workbench, summary } = await service(f);
  const entry = await workbench.importSession(f.input);
  const [started] = await workbench.startAnalyses({ sessions: [entry.id], details: false });
  const id = started!.id;
  const log = async () => (await workbench.log(id)).join('\n');
  const settled = () =>
    until(
      async () => {
        const s = await summary(id);
        return ['complete', 'failed'].includes(s.state) && !s.managed && s;
      },
      'the analysis to settle',
      log,
    );
  const done = await settled();
  assert.equal(done.state, 'complete', await log());
  assert.equal(done.canRequestDetails, true);
  const cards = () => f.model.calls.filter((c) => c.phase === 'card').length;
  assert.equal(cards(), 0);
  const before = await workbench.analysis(id);
  const [target] = before.skippedDetails ?? [];
  assert.ok(target, 'the block without a card is listed');
  assert.equal(before.pendingDetails, undefined);
  await assert.rejects(workbench.requestDetails(id, { targets: ['g9'] }), /Unknown block/);

  // Hold the card back until the requests made while it is written are checked.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  f.model.intercept(async (_c, phase) => {
    if (phase === 'questions') await held;
  });
  const asked = await workbench.requestDetails(id, { targets: [target] });
  assert.equal(asked.canRequestDetails, true, 'more cards can be asked for while one is written');
  const writing = await workbench.analysis(id);
  assert.deepEqual(writing.pendingDetails, [target], 'the card shows as being written at once');
  assert.equal(writing.skippedDetails, undefined);
  await workbench.requestDetails(id, { targets: 'all' });
  release();
  const after = await settled();
  assert.equal(after.state, 'complete', await log());
  assert.equal(after.canRequestDetails, true);
  assert.equal(cards(), 1, 'the next run reuses the card the first one wrote');
  const shown = await workbench.analysis(id);
  assert.equal(shown.skippedDetails, undefined);
  assert.equal(shown.pendingDetails, undefined);
  assert.ok(shown.presentation!.nodes.find((n) => n.target.id === target)!.sections.length > 0);
  const runs = (await workbench.log(id)).filter((line) => line.includes('--details-only'));
  assert.equal(runs.length, 2, 'cards asked for meanwhile are written by one more run');
  assert.match(runs[0]!, new RegExp(`--details ${target}$`));
  assert.match(runs[1]!, /--details all$/);
});

test('deleting an analysis removes the files the service wrote and keeps those written elsewhere', async (t) => {
  const f = await fixture(t, 'claude-code', 9);
  const { workbench, summary } = await service(f);
  const entry = await workbench.importSession(f.input);
  const [started] = await workbench.startAnalyses({ sessions: [entry.id] });
  const id = started!.id;
  assert.equal(started!.stored, true);
  await assert.rejects(workbench.deleteAnalysis(id), /running/);
  const done = await until(async () => {
    const s = await summary(id);
    return ['complete', 'failed'].includes(s.state) && !s.managed && s;
  }, 'the analysis to settle');
  assert.equal(done.state, 'complete');
  const registry = join(f.root, 'work', 'analyses', 'registry');
  assert.ok((await readdir(registry)).includes(id + '.json'));

  assert.deepEqual(await workbench.deleteAnalysis(id), { id, removedFiles: true });
  await assert.rejects(stat(done.directory), /ENOENT/);
  assert.deepEqual(
    (await readdir(registry)).filter((name) => name.startsWith(id)),
    [],
    'the record and its log are gone',
  );
  assert.equal((await workbench.analyses()).length, 0);
  assert.deepEqual((await workbench.sessions())[0]!.analyses, []);
  await assert.rejects(workbench.analysis(id), /Unknown analysis/);
  await assert.rejects(workbench.deleteAnalysis(id), /Unknown analysis/);
  await workbench.flush();
  assert.equal(
    (await workbench.analyses()).length,
    0,
    'a later registry read does not bring it back',
  );

  // A command-line analysis written outside the work directory only leaves the list.
  assert.equal(await f.run(), 0, f.errors());
  const attached = await workbench.attach(f.out);
  assert.equal(attached.stored, undefined);
  assert.deepEqual(await workbench.deleteAnalysis(attached.id), {
    id: attached.id,
    removedFiles: false,
  });
  assert.ok((await stat(join(f.out, 'analysis.manifest.json'))).isFile());
  assert.equal((await workbench.analyses()).length, 0);
});

test('the service counts actions added to a finished log and continues the analysis with them', async (t) => {
  const f = await fixture(t, 'claude-code', 9);
  const { workbench, summary } = await service(f);
  const entry = await workbench.importSession(f.input);
  const [started] = await workbench.startAnalyses({ sessions: [entry.id] });
  const id = started!.id;
  const log = async () => (await workbench.log(id)).join('\n');
  const finished = async (actions: number) =>
    until(
      async () => {
        const s = await summary(id);
        return (
          ((s.state === 'complete' && s.analyzedActions === actions) || s.state === 'failed') && s
        );
      },
      `${actions} analyzed actions`,
      log,
    );
  const first = await finished(9);
  assert.equal(first.state, 'complete', await log());
  assert.equal(first.sourceActions, 9);

  await appendFile(f.input, jsonl(Array.from({ length: 4 }, (_, i) => message(9 + i))));
  // Opening the analysis measures its log again.
  await workbench.analysis(id);
  const grown = await until(
    async () => {
      const s = await summary(id);
      return s.sourceActions === 13 && s;
    },
    'the grown log',
    log,
  );
  assert.equal(grown.state, 'complete');
  assert.equal(grown.analyzedActions, 9);

  await workbench.control(id, 'resume');
  const done = await finished(13);
  assert.equal(done.state, 'complete', await log());
  assert.equal(done.sourceActions, 13);
  await assert.rejects(workbench.control(id, 'resume'), /no new actions/);
});

test('a followed session continues its complete analysis by itself until it is unfollowed', async (t) => {
  const f = await fixture(t, 'claude-code', 9);
  const { workbench, summary } = await service(f);
  const entry = await workbench.importSession(f.input);
  const [started] = await workbench.startAnalyses({ sessions: [entry.id] });
  const id = started!.id;
  const log = async () => (await workbench.log(id)).join('\n');
  const analyzed = (actions: number) =>
    until(
      async () => {
        const s = await summary(id);
        return (
          ((s.state === 'complete' && s.analyzedActions === actions) || s.state === 'failed') && s
        );
      },
      `${actions} analyzed actions`,
      log,
    );
  assert.equal((await analyzed(9)).state, 'complete', await log());

  assert.equal((await workbench.followSession(entry.id, true)).follow, true);
  await appendFile(f.input, jsonl(Array.from({ length: 4 }, (_, i) => message(9 + i))));
  const done = await analyzed(13);
  assert.equal(done.state, 'complete', await log());
  assert.equal((await workbench.sessions())[0]!.follow, true);

  assert.equal((await workbench.followSession(entry.id, false)).follow, undefined);
  await appendFile(f.input, jsonl([message(13)]));
  await workbench.analysis(id);
  await until(async () => (await summary(id)).sourceActions === 14 && true, 'the grown log');
  await new Promise((r) => setTimeout(r, 300));
  const idle = await summary(id);
  assert.equal(idle.state, 'complete');
  assert.equal(idle.analyzedActions, 13, 'an unfollowed session waits for Continue');
});

test('a live session grows its tree as the log is written and finishes on request', async (t) => {
  const f = await fixture(t, 'claude-code', 9);
  const { workbench, summary } = await service(f);
  const entry = await workbench.importSession(f.input);
  const [started] = await workbench.startAnalyses({ sessions: [entry.id], live: true });
  const id = started!.id;
  const log = async () => (await workbench.log(id)).join('\n');
  const first = await until(
    async () => {
      const s = await summary(id);
      return s.state === 'watching' && s.batches >= 1 && s;
    },
    'the first batch while watching',
    log,
  );
  assert.equal(first.mode, 'live');
  assert.ok(first.analyzedActions < 17);
  await assert.rejects(workbench.control(id, 'resume'), /already running/);

  await appendFile(f.input, jsonl(Array.from({ length: 8 }, (_, i) => message(9 + i))));
  await until(async () => (await summary(id)).observedActions === 17, 'the appended actions', log);
  await workbench.control(id, 'finish');
  const done = await until(
    async () => {
      const s = await summary(id);
      return ['complete', 'failed'].includes(s.state) && !s.managed && s;
    },
    'the finished analysis',
    log,
  );
  assert.equal(done.state, 'complete', (await workbench.log(id)).join('\n'));
  assert.equal(done.analyzedActions, 17);
  const { frames } = await workbench.analysis(id);
  assert.equal(frames.at(-1)!.actions.to, 17);
  const manifest = await json(join(done.directory, 'analysis.manifest.json'));
  assert.equal(manifest.mode, 'live');
  assert.equal(manifest.inputHashes['inputs/session.jsonl'], undefined, 'live logs are not frozen');
});

test('watching a complete analysis keeps its tree and goes on live until finished', async (t) => {
  const f = await fixture(t, 'claude-code', 9);
  const { workbench, summary } = await service(f);
  const entry = await workbench.importSession(f.input);
  const [started] = await workbench.startAnalyses({ sessions: [entry.id] });
  const id = started!.id;
  const log = async () => (await workbench.log(id)).join('\n');
  const complete = await until(
    async () => {
      const s = await summary(id);
      return ['complete', 'failed'].includes(s.state) && !s.managed && s;
    },
    'the complete analysis',
    log,
  );
  assert.equal(complete.state, 'complete', await log());
  const before = (await workbench.analysis(id)).frames.map((frame) => frame.actions);

  await workbench.control(id, 'watch');
  await assert.rejects(workbench.control(id, 'watch'), /already running/);
  await until(async () => (await summary(id)).state === 'watching' && true, 'watching', log);
  assert.equal((await summary(id)).mode, 'live');
  await appendFile(f.input, jsonl(Array.from({ length: 8 }, (_, i) => message(9 + i))));
  await until(async () => (await summary(id)).observedActions === 17, 'the appended actions', log);
  await workbench.control(id, 'finish');
  const done = await until(
    async () => {
      const s = await summary(id);
      return ['complete', 'failed'].includes(s.state) && !s.managed && s;
    },
    'the finished analysis',
    log,
  );
  assert.equal(done.state, 'complete', await log());
  assert.equal(done.analyzedActions, 17);
  const after = (await workbench.analysis(id)).frames.map((frame) => frame.actions);
  assert.deepEqual(after.slice(0, before.length), before, 'earlier batches are kept');
  assert.equal(after.at(-1)!.to, 17);
  const manifest = await json(join(done.directory, 'analysis.manifest.json'));
  assert.equal(manifest.mode, 'live');
});

test('a command-line analysis shows its tree in a temporary viewer that closes with the run', async (t) => {
  const f = await fixture(t, 'claude-code', 9);
  const work = join(f.root, 'work');
  let origin = '';
  let checked: AnalysisSummary | undefined;
  let failure: unknown;
  // Assertions inside the scripted model would surface as SDK failures; report them here.
  f.model.intercept(async (_c, phase) => {
    if (phase !== 'questions' || checked || failure) return;
    try {
      const url = new URL(/Watch the tree being built: (\S+)/.exec(f.errors())![1]!);
      origin = url.origin;
      const headers = { authorization: 'Bearer ' + url.searchParams.get('token') };
      const id = url.hash.replace('#/analysis/', '');
      const state = await (await fetch(origin + '/api/state', { headers })).json();
      assert.equal(state.mode, 'viewer');
      assert.equal(state.focus, id);
      const response = await fetch(`${origin}/api/analyses/${id}`, { headers });
      const data = (await response.json()) as AnalysisData;
      assert.equal(response.status, 200, JSON.stringify(data));
      assert.equal(decodeFrames(data.frames).length, data.summary.batches);
      checked = data.summary;
    } catch (error) {
      failure = error;
    }
  });
  const code = await runAnalysis(f.args, f.output, {
    configuration: f.configuration,
    announce: (start) =>
      announceAnalysis(start, f.output, { workDirectory: work, version: 'test' }),
  });
  if (failure) throw failure;
  assert.equal(code, 0, f.errors());
  assert.ok(checked && checked.batches >= 1, 'the viewer served the tree during the run');
  await assert.rejects(fetch(origin + '/api/state'), 'the viewer closed with the run');
  const registered = await readdir(join(work, 'analyses', 'registry'));
  assert.deepEqual(registered, [checked.id + '.json'], 'a later service lists the analysis');
});

/** An analysis service over the fixture, in the analysis-service folder of its work directory. */
async function analysisService(f: Awaited<ReturnType<typeof fixture>>) {
  const configPath = join(f.root, 'config.json');
  await writeFile(
    configPath,
    JSON.stringify({ agent: { client: 'claude', model: 'fixture-label' } }),
  );
  const host = await AnalysisService.open({
    workDirectory: analysisServiceDirectory(join(f.root, 'work')),
    configPath,
    version: 'test',
    pollMs: 30,
    runAnalysis: (args, output, run) =>
      runAnalysis(
        [
          ...args,
          '--present-model',
          'fixture-present',
          '--state-dir',
          join(f.root, 'private-agents'),
          ...smallBatches,
        ],
        output,
        run,
      ),
  });
  const server = await startAnalysisService(host, { token: 'service-token-'.padEnd(40, 'x') });
  f.closing.push(async () => {
    await server.close();
    await host.close();
  });
  const headers = { authorization: `Bearer ${server.token}` };
  const call = async <T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
  ) => {
    const response = await fetch(server.url + path, {
      method,
      headers: {
        ...headers,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as T };
  };
  const upload = async (query: string, log: Uint8Array) => {
    const response = await fetch(`${server.url}/analyses${query}`, {
      method: 'POST',
      headers: { ...headers, 'content-encoding': 'gzip', 'content-type': 'application/x-ndjson' },
      body: gzipSync(log),
    });
    return { status: response.status, body: (await response.json()) as ServiceAnalysis };
  };
  return { host, server, headers, call, upload, configPath };
}

test('the analysis service analyzes an uploaded log with a profile and serves its result and files', async (t) => {
  const f = await fixture(t);
  const { server, headers, call, upload } = await analysisService(f);
  assert.equal((await fetch(server.url)).status, 401, 'every request needs the token');
  assert.equal((await call('GET', '')).body.service, 'tracemetis');

  const bad = await call<{ error: { message: string } }>('PUT', '/profiles/scripted', {
    agent: { client: 'claude', provider: 'missing' },
  });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error.message, /“missing” is not defined/);
  const saved = await call<{ profiles: { name: string }[] }>('PUT', '/profiles/scripted', {
    description: 'The scripted model',
    agent: { client: 'claude', model: 'fixture-label' },
    details: 'none',
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(
    saved.body.profiles.map((p) => p.name),
    ['default', 'scripted'],
  );
  assert.equal((await call('POST', '/profiles/scripted/default')).body.default, 'scripted');

  const log = await readFile(f.input);
  await call('POST', '/service/pause');
  assert.equal((await upload('', log)).status, 503, 'a paused service takes no work');
  await call('POST', '/service/resume');
  assert.equal((await upload('', Buffer.from('not a session log\n'))).status, 400);

  const accepted = await upload('?title=Scripted%20run', log);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  assert.equal(accepted.body.profile, 'scripted');
  assert.equal(accepted.body.format, 'claude-code');
  const id = accepted.body.id;
  const done = await until(
    async () => {
      const { body } = await call<ServiceAnalysis>('GET', `/analyses/${id}`);
      return ['complete', 'failed'].includes(body.state) && body;
    },
    'the uploaded analysis',
    async () =>
      (await call<{ lines: string[] }>('GET', `/analyses/${id}/log`)).body.lines.join('\n'),
  );
  assert.equal(done.state, 'complete', done.error);
  assert.equal(done.title, 'Scripted run');
  assert.equal(done.batches, 3);
  assert.equal(done.analyzedActions, 17);
  assert.equal(done.language, 'en');

  const result = await call<{
    snapshot: { revision: number; goals: { id: string }[] };
    labels: Record<string, { title: string }>;
  }>('GET', `/analyses/${id}/result`);
  assert.equal(result.body.snapshot.revision, 3);
  assert.equal(result.body.labels[result.body.snapshot.goals[0]!.id]!.title, 'Complete task');
  const files = (await call<{ files: { path: string }[] }>('GET', `/analyses/${id}/files`)).body
    .files;
  const paths = files.map((file) => file.path);
  assert.ok(paths.includes('analysis.manifest.json') && paths.includes('goals/batches.json'));
  assert.ok(!paths.some((p) => p.endsWith('.running') || p.endsWith('.tmp')));
  const manifest = await fetch(`${server.url}/analyses/${id}/files/analysis.manifest.json`, {
    headers,
  });
  assert.equal(((await manifest.json()) as { format: string }).format, 'claude-code');
  assert.ok(Number(manifest.headers.get('x-tracemetis-mtime')) > 0);
  const escape = await fetch(`${server.url}/analyses/${id}/files/..%2F..%2Ftoken`, { headers });
  assert.equal(escape.status, 400, 'no file outside the analysis directory');
  assert.match(
    (await call<{ lines: string[] }>('GET', `/analyses/${id}/log`)).body.lines[0]!,
    /^\$ tracemetis analyze/,
  );
  assert.equal(
    (await call<{ analyses: { complete: number } }>('GET', '/service')).body.analyses.complete,
    1,
  );
  const lines = (await call<{ lines: { text: string }[] }>('GET', '/service/logs?after=0')).body
    .lines;
  assert.ok(lines.some((l) => l.text.startsWith('Accepted Claude Code log “Scripted run”')));
  assert.ok(lines.some((l) => l.text.startsWith('Finished “Scripted run”')));

  assert.equal((await call('DELETE', `/analyses/${id}`)).status, 200);
  assert.equal((await call('GET', `/analyses/${id}`)).status, 404);
  const panel = await fetch(server.panelUrl);
  assert.match(panel.headers.get('content-security-policy') ?? '', /script-src 'self'/);
  assert.match(await panel.text(), /panel\.js/);
});

test('the web app runs a session on the analysis service and shows the copied tree as it grows', async (t) => {
  const f = await fixture(t);
  // Slow batches down so the copies see each commit before the next one.
  f.model.intercept(async (_c, phase) => {
    if (phase === 'label') await new Promise((r) => setTimeout(r, 300));
  });
  const { host, server, configPath } = await analysisService(f);
  const { workbench, summary } = await service(f);
  // The service of this computer lends its token to an address that names it, also as localhost.
  await writeService(analysisServiceDirectory(join(f.root, 'work')), {
    pid: process.pid,
    url: server.url,
    port: server.port,
    token: server.token,
    startedAt: new Date().toISOString(),
  });
  const address = server.url.replace('127.0.0.1', 'localhost');
  await writeFile(
    configPath,
    JSON.stringify({
      agent: { client: 'claude', model: 'fixture-label' },
      service: { url: address },
    }),
  );
  const view = await workbench.config();
  assert.equal(view.service?.url, address);
  assert.equal(view.service?.local?.url, server.url);
  const probe = await workbench.probeService();
  assert.equal(probe.profiles.default, 'default');
  assert.equal(probe.info.state, 'running');

  const entry = await workbench.importSession(f.input);
  await assert.rejects(
    workbench.startAnalyses({ sessions: [entry.id], service: { profile: 'missing' } }),
    /no profile named missing/,
  );
  await assert.rejects(
    workbench.startAnalyses({ sessions: [entry.id], live: true, service: {} }),
    /complete logs/,
  );
  const [started] = await workbench.startAnalyses({ sessions: [entry.id], service: {} });
  const id = started!.id;
  assert.equal(started!.service?.url, address);
  const seen: number[] = [];
  const reads: Promise<unknown>[] = [];
  const stop = workbench.subscribe((event) => {
    if (event.type === 'analysis' && event.id === id)
      reads.push(workbench.analysis(id).then((s) => seen.push(s.frames.length)));
  });
  const log = async () => (await workbench.log(id)).join('\n');
  const done = await until(
    async () => {
      const s = await summary(id);
      return ['complete', 'failed'].includes(s.state) && !s.managed && s;
    },
    'the analysis on the service',
    log,
  );
  stop();
  await Promise.all(reads);
  assert.equal(done.state, 'complete', await log());
  assert.equal(done.batches, 3);
  assert.equal(done.analyzedActions, 17);
  assert.equal(done.service?.profile, 'default');
  assert.ok(done.service?.id);
  assert.ok(
    seen.some((n) => n > 0 && n < 3),
    'the tree showed while it grew: ' + seen,
  );
  const text = await log();
  assert.match(text, /Uploading the log/);
  assert.match(text, /\$ tracemetis analyze claude-code/, 'the service’s log is relayed');
  const snapshot = await workbench.analysis(id);
  assert.equal(snapshot.frames.length, 3);
  assert.equal(snapshot.actions.length, 17);
  assert.ok(snapshot.presentation, 'detail cards come with the files');
  assert.match((await workbench.exportPage(id)).html, /id="tracemetis-page"/);
  assert.ok(!(await readdir(done.directory)).includes('.running'));
  assert.equal((await host.analysis(done.service!.id!)).state, 'complete');

  // Actions the agent added since continue the analysis on the service.
  await appendFile(f.input, jsonl(Array.from({ length: 4 }, (_, i) => message(17 + i))));
  await workbench.analysis(id);
  await until(async () => (await summary(id)).sourceActions === 21 && true, 'the grown log');
  await workbench.control(id, 'resume');
  const continued = await until(
    async () => {
      const s = await summary(id);
      return ((s.state === 'complete' && s.analyzedActions === 21) || s.state === 'failed') && s;
    },
    'the continued analysis',
    log,
  );
  assert.equal(continued.state, 'complete', await log());
  assert.equal(continued.service?.id, done.service?.id, 'the same analysis went on');
  assert.equal((await host.analyses()).length, 1);
  await assert.rejects(workbench.control(id, 'watch'), /complete logs/);

  await workbench.deleteAnalysis(id);
  await until(async () => (await host.analyses()).length === 0 && true, 'the service to forget it');
});

test('analyze --service runs on the analysis service and the output directory receives its files', async (t) => {
  const f = await fixture(t, 'claude-code', 9);
  const { server } = await analysisService(f);
  const configuration: UserConfig = {
    ...f.configuration,
    service: { url: server.url, token: server.token, default: true },
  };
  const args = ['claude-code', f.input, '--out', f.out];
  assert.equal(
    await runAnalysis([...args, '--service', '--model', 'other'], f.output, { configuration }),
    1,
  );
  assert.match(f.errors(), /--model does not apply on the analysis service/);
  assert.equal(
    await runAnalysis(args, f.output, { configuration, serviceDefault: true }),
    0,
    f.errors(),
  );
  const binding = await json(join(f.out, 'analysis.service.json'));
  assert.equal(binding.url, server.url);
  assert.ok(binding.id);
  assert.equal((await json(join(f.out, 'analysis.state.json'))).status, 'complete');
  assert.ok((await stat(join(f.out, 'session.html'))).isFile());
  assert.ok(!(await readdir(f.out)).includes('.running'));
  assert.equal(
    await runAnalysis([...args, '--resume', '--no-service'], f.output, { configuration }),
    1,
  );
  assert.match(f.errors(), /runs on the analysis service; resume it without --no-service/);
});

test('closing the web app leaves the analysis running on the service and a restart follows it again', async (t) => {
  const f = await fixture(t);
  f.model.intercept(async (_c, phase) => {
    if (phase === 'label') await new Promise((r) => setTimeout(r, 300));
  });
  const { host, server, configPath } = await analysisService(f);
  const { workbench } = await service(f);
  await writeFile(
    configPath,
    JSON.stringify({
      agent: { client: 'claude', model: 'fixture-label' },
      service: { url: server.url, token: server.token },
    }),
  );
  const entry = await workbench.importSession(f.input);
  const [started] = await workbench.startAnalyses({ sessions: [entry.id], service: {} });
  const remote = await until(
    async () => (await workbench.analyses()).find((a) => a.id === started!.id)?.service?.id,
    'the upload',
  );
  await workbench.close();
  assert.ok(
    ['queued', 'running'].includes((await host.analysis(remote)).state),
    'closing the app does not stop the analysis there',
  );

  const again = await Workbench.open({
    workDirectory: join(f.root, 'work'),
    configPath,
    version: 'test',
    mode: 'service',
    pollMs: 30,
  });
  f.closing.push(() => again.close());
  const done = await until(
    async () => {
      const s = (await again.analyses()).find((a) => a.id === started!.id)!;
      return ['complete', 'failed'].includes(s.state) && !s.managed && s;
    },
    'the followed analysis',
    async () => (await again.log(started!.id)).join('\n'),
  );
  assert.equal(done.state, 'complete', (await again.log(started!.id)).join('\n'));
  assert.equal(done.analyzedActions, 17);
  assert.equal((await again.analysis(started!.id)).frames.length, 3);
  assert.equal((await host.analyses()).length, 1, 'nothing was uploaded twice');
});

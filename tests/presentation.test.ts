import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type {
  Action,
  GoalSnapshot,
  ModelProvider,
  ModelRequest,
  SessionStageContext,
  StageProgress,
} from '@tracemetis/core';
import {
  displayPlugin,
  detailsPlugin,
  generateDisplay,
  generateDetails,
  parseConfig,
  presentationFromNames,
  type Inputs,
  type DisplayStage,
} from '@tracemetis/presentation';
import { PluginRegistry, parsePresentation } from '@tracemetis/runtime';
import { renderExport } from '@tracemetis/web';
import { runCli } from 'tracemetis';

function fixture() {
  const actions: Action[] = [
    {
      id: 'a',
      eventIds: ['e'],
      kind: 'tool',
      sessionId: 's',
      agentId: 'main',
      description: '阅读材料，写出方案',
    },
  ];
  const evidence = [{ source: { uri: 'trace', locator: 'line:1' }, eventId: 'e' }];
  const snapshot: GoalSnapshot = {
    schemaVersion: '0.1',
    runId: 'r',
    sessionId: 's',
    revision: 1,
    goals: [
      {
        id: 'g',
        parentId: null,
        kind: 'goal',
        track: 'main',
        title: '编写方案',
        status: 'achieved',
        evidence,
        versions: [],
        requirements: [],
        incidents: [],
        skippedSteps: [],
      },
    ],
    constraints: [],
    assignments: [
      {
        actionId: 'a',
        target: { kind: 'goal', id: 'g' },
        rationale: { text: '属于目标', basis: 'observed', evidence },
      },
    ],
    relations: [],
    uncertainties: [],
  };
  const inputs: Inputs = {
    'analysis.snapshot': snapshot,
    'trace.actions': actions,
    'trace.events': [],
    'presentation.materials': {},
  };
  const context: SessionStageContext = {
    runId: 'r',
    sessionId: 's',
    revision: 1,
    locale: 'zh-CN',
    signal: new AbortController().signal,
    budget: {
      maxModelCalls: 20,
      maxInputTokens: 10000,
      maxOutputTokens: 10000,
      maxRepairRounds: 1,
    },
  };
  return { inputs, context };
}
/** The fixture with a second goal, `s/k`, and the display names of both. */
function twoNodes() {
  const { inputs, context } = fixture();
  const snapshot = inputs['analysis.snapshot'];
  const second = {
    ...snapshot.goals[0]!,
    id: 's/k',
    title: '核对方案',
    evidence: [{ source: { uri: 'trace', locator: 'line:2' }, eventId: 'f' }],
  };
  const data: Inputs = {
    ...inputs,
    'analysis.snapshot': {
      ...snapshot,
      goals: [...snapshot.goals, second],
      assignments: [
        ...snapshot.assignments,
        {
          actionId: 'b',
          target: { kind: 'goal', id: 's/k' },
          rationale: { text: '属于目标', basis: 'observed', evidence: second.evidence },
        },
      ],
    },
    'trace.actions': [
      ...inputs['trace.actions'],
      { ...inputs['trace.actions'][0]!, id: 'b', eventIds: ['f'], description: '核对方案' },
    ],
  };
  const base = presentationFromNames(
    data['analysis.snapshot'],
    { goals: { g: { short: '写方案' }, k: { short: '核对' } }, constraints: {} },
    'zh-CN',
  );
  return { data, base, context };
}
const claim = { text: '方案已写成', basis: 'reported', refs: ['a1'] };
const display = { nodes: [{ id: 'n1', title: '写方案', result: claim, versions: [] }] };
const qs = '## 方案内容\n\n写了什么？\n';
const card = '## 方案内容\n\n- **产物**：方案已写成\n- **要求**：含研究要求\n';
const restructured =
  '<card>\n> **方案已写成**\n\n## 方案内容\n\n| 项目 | 说明 |\n| --- | --- |\n| 产物 | 方案已写成 |\n| 要求 | 含研究要求 |\n</card>';
const cardText =
  '> **方案已写成**\n\n## 方案内容\n\n| 项目 | 说明 |\n| --- | --- |\n| 产物 | 方案已写成 |\n| 要求 | 含研究要求 |';
function fake(replies: unknown[]) {
  const calls: { id: number; request: ModelRequest }[] = [],
    closed: number[] = [];
  let count = 0;
  const provider: ModelProvider = {
    generate: async () => {
      throw new Error('Must use conversations');
    },
    async openConversation() {
      const id = ++count;
      return {
        async generate(request) {
          calls.push({ id, request });
          const value = replies.shift();
          if (value instanceof Error) throw value;
          if (!value) throw new Error('No scripted reply');
          return {
            model: 'test',
            content: typeof value === 'string' ? value : JSON.stringify(value),
            inputTokens: 1,
            outputTokens: 1,
            conversationId: String(id),
          };
        },
        async close() {
          closed.push(id);
        },
      };
    },
  };
  return { provider, calls, closed };
}
test('stage plugins use isolated three-turn conversations and export the Markdown card', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'presentation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { inputs, context } = fixture(),
    model = fake([display, qs, card, restructured]),
    config = parseConfig({ model: 'test', directory: join(dir, 'display') });
  const registry = new PluginRegistry('stage');
  const instance = await displayPlugin.create(
    config,
    { model: model.provider },
    { signal: context.signal, logger: { info() {}, debug() {}, error() {}, warn() {} } },
  );
  registry.register(displayPlugin.manifest, instance.service);
  assert.equal(detailsPlugin.manifest.dependencies.model, 'model');
  const base = await (registry.resolve(displayPlugin.manifest.id) as DisplayStage).run(
    { inputs },
    context,
  );
  const progress: StageProgress[] = [];
  const p = await generateDetails(
    { ...config, directory: join(dir, 'nodes') },
    model.provider,
    { ...inputs, 'presentation.display': base },
    { ...context, onProgress: (step) => progress.push(step) },
  );
  const total = base.nodes.length;
  assert.deepEqual(progress[0], { done: 0, total, failed: 0 });
  assert.deepEqual(progress.at(-1), { done: total, total, failed: 0 });
  assert.equal(progress.length, total + 1, 'one report before the cards and one per card');
  assert.deepEqual(
    model.calls.map((c) => c.id),
    [1, 2, 2, 2],
  );
  assert.deepEqual(model.closed, [1, 2]);
  // The detail turns carry no system prompt; the first one opens with the node's material.
  assert.deepEqual(
    model.calls[3]!.request.messages.map((m) => m.role),
    ['user', 'assistant', 'user', 'assistant', 'user'],
  );
  const first = model.calls[1]!.request.messages[0]!.content;
  assert.ok(first.startsWith('## 「编写方案」这个节点的资料\n'));
  assert.ok(first.includes('\n---\n\n这是一棵从 Agent 运行日志'));
  assert.ok(first.includes('对于“编写方案”这个节点'));
  assert.ok(first.includes('1. **tool**：阅读材料，写出方案'));
  assert.equal(
    model.calls[2]!.request.messages.at(-1)!.content.split('\n')[0],
    '结合该节点的数据，解答上面提炼出的几个问题，并整理为前端节点的详情卡片。',
  );
  assert.deepEqual(p.nodes[0]!.sections, [{ blocks: [{ kind: 'markdown', text: cardText }] }]);
  assert.equal(
    await readFile(join(dir, 'nodes/n1/attempt-001/restructured.md'), 'utf8'),
    restructured,
  );
  parsePresentation(p, inputs['analysis.snapshot']);
  const html = await renderExport({
    sessions: [
      {
        sessionId: 's',
        snapshot: inputs['analysis.snapshot'],
        actions: inputs['trace.actions'],
        events: [],
        presentation: p,
      },
    ],
  });
  assert.ok(html.includes('方案内容'));
  assert.ok(html.includes('写方案'));
  // Accepted results are revalidated and reused without opening another agent.
  assert.deepEqual(
    await generateDetails(
      { ...config, directory: join(dir, 'nodes') },
      model.provider,
      { ...inputs, 'presentation.display': base },
      context,
    ),
    p,
  );
  assert.equal(model.calls.length, 4);
  await instance.dispose();
  const changed = {
    ...inputs,
    'presentation.display': { ...base, nodes: base.nodes.map((n) => ({ ...n, title: '新标题' })) },
  };
  await assert.rejects(
    generateDetails({ ...config, directory: join(dir, 'nodes') }, model.provider, changed, context),
    /failed/,
  );
});
test('only the nodes asked for get detail cards; the others keep the card written before, else their display text', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'presentation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { data, base, context } = twoNodes();
  const options = { ...parseConfig({ model: 'test', directory: dir }), directory: join(dir, 'n') };
  assert.equal(options.concurrency, 2, 'two cards are written at once by default');
  const none = fake([]);
  const empty = await generateDetails(
    { ...options, targets: [] },
    none.provider,
    { ...data, 'presentation.display': base },
    context,
  );
  assert.deepEqual(empty, base);
  assert.equal(none.calls.length, 0);

  const model = fake([qs, card, restructured]);
  const progress: StageProgress[] = [];
  // A node is named with or without the session prefix.
  const p = await generateDetails(
    { ...options, targets: ['k'] },
    model.provider,
    { ...data, 'presentation.display': base },
    { ...context, onProgress: (step) => progress.push(step) },
  );
  assert.equal(model.calls.length, 3);
  assert.deepEqual(progress.at(-1), { done: 1, total: 1, failed: 0 });
  assert.deepEqual(
    p.nodes.map((n) => [n.target.id, n.sections.length > 0]),
    [
      ['g', false],
      ['s/k', true],
    ],
  );
  assert.deepEqual(p.nodes[0], base.nodes[0]);
  parsePresentation(p, data['analysis.snapshot']);

  // Asking for the other node writes that one only and keeps the card written before.
  const more = fake([qs, card, restructured]);
  const both = await generateDetails(
    { ...options, targets: ['g'] },
    more.provider,
    { ...data, 'presentation.display': base },
    context,
  );
  assert.equal(more.calls.length, 3, 'one card, three turns');
  assert.deepEqual(
    both.nodes.map((n) => [n.target.id, n.sections.length > 0]),
    [
      ['g', true],
      ['s/k', true],
    ],
  );
  assert.deepEqual(both.nodes[1], p.nodes[1]);
  assert.throws(() => parseConfig({ directory: dir, targets: [''] }), /targets/);
});
test('invalid display and a card without its tags receive bounded repairs in the same conversation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'presentation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { inputs, context } = fixture(),
    model = fake([{ nodes: [] }, display, qs, card, cardText, restructured]);
  const config = parseConfig({ model: 'test', directory: join(dir, 'display') });
  const base = await generateDisplay(config, model.provider, inputs, context);
  await generateDetails(
    { ...config, directory: join(dir, 'nodes') },
    model.provider,
    { ...inputs, 'presentation.display': base },
    context,
  );
  assert.deepEqual(
    model.calls.map((c) => c.id),
    [1, 1, 2, 2, 2, 2],
  );
  assert.equal(
    JSON.parse(await readFile(join(dir, 'nodes/n1/attempt-001/03-restructure.check.json'), 'utf8'))
      .passed,
    false,
  );
  assert.match(
    model.calls[5]!.request.messages.at(-1)!.content,
    /^没有找到成对的 <card> 和 <\/card>/,
  );
});
test('a card still without its tags after the repair and the retry fails instead of using the whole reply', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'presentation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { inputs, context } = fixture(),
    model = fake([display, qs, card, cardText, cardText, qs, card, cardText, cardText]);
  const config = parseConfig({ model: 'test', directory: join(dir, 'display') });
  const base = await generateDisplay(config, model.provider, inputs, context);
  await assert.rejects(
    generateDetails(
      { ...config, directory: join(dir, 'nodes') },
      model.provider,
      { ...inputs, 'presentation.display': base },
      context,
    ),
    /1 of 1 detail cards failed, first n1: restructure validation failed/,
  );
  assert.equal(model.calls.length, 9, 'the card is written twice before it fails');
});
test('interrupted nodes preserve the attempt and restart all three turns in a new conversation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'presentation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { inputs, context } = fixture(),
    model = fake([display, qs, new Error('temporary failure'), qs, card, restructured]);
  const config = parseConfig({ model: 'test', directory: join(dir, 'display') });
  const base = await generateDisplay(config, model.provider, inputs, context);
  const detail = { ...config, directory: join(dir, 'nodes') },
    data = { ...inputs, 'presentation.display': base };
  await assert.rejects(
    generateDetails({ ...detail, retries: 0 }, model.provider, data, context),
    /failed/,
  );
  await generateDetails({ ...detail, retryOutputTokens: 16000 }, model.provider, data, context);
  assert.deepEqual(
    model.calls.map((c) => c.id),
    [1, 2, 2, 3, 3, 3],
  );
  assert.equal(model.calls[2]!.request.maxOutputTokens, 8000);
  assert.equal(model.calls[3]!.request.maxOutputTokens, context.budget.maxOutputTokens);
  assert.deepEqual((await readdir(join(dir, 'nodes/n1'))).sort(), [
    'accepted.json',
    'attempt-001',
    'attempt-002',
  ]);
});
test('a failed card is retried in the same run, then skipped so the other cards finish', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'presentation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { data, base, context } = twoNodes();
  const options = {
    ...parseConfig({ model: 'test', directory: dir, concurrency: 1, retryOutputTokens: 16000 }),
    directory: join(dir, 'n'),
  };
  // The first card is cut off twice; the second one is written.
  const model = fake([
    qs,
    new Error('truncated'),
    new Error('truncated again'),
    qs,
    card,
    restructured,
  ]);
  const progress: StageProgress[] = [];
  const p = await generateDetails(
    options,
    model.provider,
    { ...data, 'presentation.display': base },
    { ...context, onProgress: (step) => progress.push(step) },
  );
  assert.deepEqual(
    p.nodes.map((n) => [n.target.id, n.sections.length > 0]),
    [
      ['g', false],
      ['s/k', true],
    ],
  );
  assert.deepEqual(p.nodes[0], base.nodes[0]);
  assert.deepEqual(progress.at(-1), { done: 1, total: 2, failed: 1 });
  assert.equal(model.calls[1]!.request.maxOutputTokens, 8000);
  // The retry gets the larger cap, less the one token the first reply spent.
  assert.equal(model.calls[2]!.request.maxOutputTokens, context.budget.maxOutputTokens - 1);
  const report = async () => JSON.parse(await readFile(join(dir, 'n/report.json'), 'utf8'));
  const failed = { id: 'n1', target: 'g', attempts: 2, message: 'truncated again' };
  assert.deepEqual((await report()).errors, [failed]);
  assert.deepEqual((await readdir(join(dir, 'n/n1'))).sort(), ['attempt-001', 'attempt-002']);
  const failureRecord = JSON.parse(
    await readFile(join(dir, 'n/n1/attempt-002/01-questions.failure.json'), 'utf8'),
  );
  assert.equal(failureRecord.phase, 'questions');
  assert.equal(failureRecord.maxOutputTokens, context.budget.maxOutputTokens - 1);

  // A run for the other card keeps reporting the failed one; asking for it again retries it.
  const display = { ...data, 'presentation.display': base };
  const other = fake([]);
  await generateDetails({ ...options, targets: ['k'] }, other.provider, display, context);
  assert.equal(other.calls.length, 0, 'the card written before is reused');
  assert.deepEqual((await report()).errors, [failed]);
  const retry = fake([qs, card, restructured]);
  const fixed = await generateDetails(
    { ...options, targets: ['g'] },
    retry.provider,
    display,
    context,
  );
  assert.ok(fixed.nodes.every((n) => n.sections.length > 0));
  assert.deepEqual((await report()).errors, []);
});
test('raising per-call output limits applies to new attempts while keeping already accepted cards', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'presentation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { data, base, context } = twoNodes();
  const bigBudget = { ...context, budget: { ...context.budget, maxOutputTokens: 60_000 } };
  const display = { ...data, 'presentation.display': base };
  const first = fake([
    qs,
    card,
    restructured,
    new Error('cut at its length'),
    new Error('still cut'),
  ]);
  await generateDetails(
    {
      ...parseConfig({ model: 'test', directory: dir, concurrency: 1 }),
      directory: join(dir, 'nodes'),
    },
    first.provider,
    display,
    bigBudget,
  );
  assert.equal(first.calls[0]!.request.maxOutputTokens, 8000);
  assert.equal(first.calls[3]!.request.maxOutputTokens, 8000);

  // Resuming with higher initial and retry caps reuses the finished card and raises the cap on the missing one.
  const resumed = fake([qs, card, restructured]);
  await generateDetails(
    {
      ...parseConfig({
        model: 'test',
        directory: dir,
        concurrency: 1,
        maxOutputTokens: 16_000,
        retryOutputTokens: 24_000,
      }),
      directory: join(dir, 'nodes'),
    },
    resumed.provider,
    display,
    bigBudget,
  );
  assert.equal(
    resumed.calls.length,
    3,
    'the already accepted card is reused without calling the model',
  );
  assert.deepEqual(
    resumed.calls.map((c) => c.request.maxOutputTokens),
    [24_000, 24_000, 24_000],
  );
});
test('cards accepted by a version that hashed the output limit are reused at a raised limit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'presentation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { data, base, context } = twoNodes();
  const display = { ...data, 'presentation.display': base };
  const nodes = join(dir, 'nodes');
  const first = fake([qs, card, restructured, qs, card, restructured]);
  await generateDetails(
    { ...parseConfig({ model: 'test', directory: dir, concurrency: 1 }), directory: nodes },
    first.provider,
    display,
    context,
  );
  const sha256 = (value: unknown) =>
    createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const cards = (await readdir(nodes, { withFileTypes: true })).filter((e) => e.isDirectory());
  assert.equal(cards.length, 2);
  for (const { name } of cards) {
    const path = (file: string) => join(nodes, name, file);
    const accepted = JSON.parse(await readFile(path('accepted.json'), 'utf8'));
    const { input } = JSON.parse(await readFile(path('attempt-001/input.json'), 'utf8'));
    const request = JSON.parse(
      await readFile(path('attempt-001/01-questions.request.json'), 'utf8'),
    );
    const system = request.messages[0]?.role === 'system' ? request.messages[0].content : undefined;
    // Earlier versions hashed the input with the 8,000-token default limit.
    const legacy = sha256({ input, model: request.model, system, outputLimit: 8000 });
    assert.notEqual(legacy, accepted.inputHash);
    await writeFile(path('accepted.json'), JSON.stringify({ ...accepted, inputHash: legacy }));
  }

  const resumed = fake([]);
  await generateDetails(
    {
      ...parseConfig({ model: 'test', directory: dir, concurrency: 1, maxOutputTokens: 16_000 }),
      directory: nodes,
    },
    resumed.provider,
    display,
    context,
  );
  assert.equal(resumed.calls.length, 0, 'cards accepted before the upgrade are not written again');
});
test('a spent budget stops the run and leaves the cards not written yet for a resume', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'presentation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { data, base, context } = twoNodes();
  const options = {
    ...parseConfig({ model: 'test', directory: dir, concurrency: 1 }),
    directory: join(dir, 'n'),
  };
  const display = { ...data, 'presentation.display': base };
  // The first card takes three calls; the budget stops the second one after its first.
  const model = fake([qs, card, restructured, qs]);
  await assert.rejects(
    generateDetails(options, model.provider, display, {
      ...context,
      budget: { ...context.budget, maxModelCalls: 4 },
    }),
    /This analysis run used up its presentation token budget \(4 model calls\)\. .*resume the analysis to continue with a fresh budget, or raise budget\.presentation\.maxModelCalls first\./,
  );
  assert.equal(model.calls.length, 4);
  const report = JSON.parse(await readFile(join(dir, 'n/report.json'), 'utf8'));
  assert.deepEqual(report.errors, [], 'no card is skipped');
  assert.equal(report.completed, 1);
  const resumed = fake([qs, card, restructured]);
  const p = await generateDetails(options, resumed.provider, display, context);
  assert.equal(resumed.calls.length, 3, 'the resume writes the remaining card only');
  assert.ok(p.nodes.every((n) => n.sections.length > 0));
});
test('the detail material gives intents, commands and the files the node wrote', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'presentation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { inputs, context } = fixture(),
    model = fake([display, qs, card, restructured]);
  const event = (id: string, kind: 'reasoning' | 'tool-call', extra: object) => ({
    schemaVersion: '0.1' as const,
    id,
    kind,
    sessionId: 's',
    agentId: 'main',
    source: { uri: 'trace', locator: id },
    ...extra,
  });
  const data: Inputs = {
    ...inputs,
    'trace.events': [
      event('r', 'reasoning', { text: 'I will write the plan to plan.md next.' }),
      event('e', 'tool-call', {
        toolCallId: 't',
        payload: { name: 'Bash', input: { command: 'cat > plan.md <<EOF\n# 方案\nEOF' } },
      }),
    ],
    'presentation.files': {
      facts: [{ writes: ['plan.md'], reads: [], outlines: [] }],
      documents: [
        {
          action: 1,
          op: 'write',
          path: 'plan.md',
          paths: ['plan.md'],
          outline: '',
          content: '# 方案\n正文',
        },
      ],
    },
  };
  const config = parseConfig({ model: 'test', directory: join(dir, 'display') });
  const base = await generateDisplay(config, model.provider, data, context);
  await generateDetails(
    { ...config, directory: join(dir, 'nodes') },
    model.provider,
    { ...data, 'presentation.display': base },
    context,
  );
  const prompt = model.calls[1]!.request.messages[0]!.content;
  assert.ok(prompt.includes('   意图：I will write the plan to plan.md next.'));
  assert.ok(prompt.includes('   命令：cat > plan.md <<EOF # 方案 EOF'));
  assert.ok(prompt.includes('<file path="plan.md" written_by="动作 1">\n# 方案\n正文\n</file>'));
});
test('unsupported providers, exhausted budgets and CLI input/output collisions fail before model calls', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'presentation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { inputs, context } = fixture(),
    config = parseConfig({ model: 'test', directory: dir }),
    model = fake([]);
  await assert.rejects(
    generateDisplay(config, { generate: model.provider.generate }, inputs, context),
    /isolated conversations/,
  );
  await assert.rejects(
    generateDisplay(config, model.provider, inputs, {
      ...context,
      budget: { ...context.budget, maxModelCalls: 0 },
    }),
    /budget/,
  );
  assert.equal(model.calls.length, 0);
  let error = '';
  const code = await runCli(
    [
      'generate-presentation',
      'same.json',
      '--actions',
      'a.jsonl',
      '--out',
      'same.json',
      '--html',
      'out.html',
      '--run-dir',
      dir,
      '--model',
      'x',
    ],
    'test',
    {
      stdout() {},
      stderr: (s) => {
        error += s;
      },
    },
  );
  assert.equal(code, 1);
  assert.match(error, /overwrite/);
});

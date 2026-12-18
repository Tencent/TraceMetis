import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GoalTree,
  actionRows,
  analyzeGoalBatch,
  buildConsolidationPack,
  checkNames,
  emptyDisplay,
  extractDocDigest,
  isCleanLeafLoop,
  labelingSystem,
  modelCaller,
  nameBatch,
  namingTodo,
  namingTree,
  planReorgs,
  renderCompactTree,
  renderWorkingBrief,
  runReorg,
  sanitizeSubtree,
  type Action,
  type ActionFacts,
  type DocumentSnapshot,
  type ModelProvider,
  type ModelRequest,
  type SessionStageContext,
  type TraceEvent,
  type WorkingLabels,
} from '@tracemetis/core';
import { documentFacts, groupActions } from '@tracemetis/trajectory';
import { execCall } from '../plugins/trajectory/dist/documents.js';

const context: SessionStageContext = {
  sessionId: 's',
  runId: 'r',
  locale: 'zh-CN',
  revision: 2,
  signal: new AbortController().signal,
  budget: { maxModelCalls: 20, maxInputTokens: 1e7, maxOutputTokens: 1e7, maxRepairRounds: 2 },
};
const source = { uri: 'mock:trace', locator: '1' };
function action(n: number, kind: Action['kind'], description: string): Action {
  return {
    id: 's/' + n,
    eventIds: ['s/' + n],
    kind,
    sessionId: 's',
    agentId: 'main',
    turnId: 't',
    startedAt: new Date(Date.UTC(2026, 0, 1, 10) + n * 60_000).toISOString(),
    description,
  };
}
const eventsOf = (actions: readonly Action[]): TraceEvent[] =>
  actions.map((a) => ({
    schemaVersion: '0.1',
    id: a.id,
    sessionId: 's',
    agentId: 'main',
    turnId: 't',
    kind:
      a.kind === 'user'
        ? 'user-message'
        : a.kind === 'assistant'
          ? 'assistant-message'
          : 'tool-call',
    source,
  }));
const ops = (...rows: object[]) =>
  '```ops\n' + rows.map((r) => JSON.stringify(r)).join('\n') + '\n```';
function fake(replies: string[]) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    async generate(request) {
      requests.push(request);
      const next = replies.shift();
      assert.ok(next !== undefined, 'unexpected call');
      return { model: 'fixture', content: next, inputTokens: 1, outputTokens: 1 };
    },
  };
  return { provider, requests };
}
const system = labelingSystem({
  'GOAL_DEFINITION.md': '# 定义',
  'REQUIREMENTS.md': '# 要求',
  'INCREMENTAL.md': '# 增量',
  'OPS.md': '# 操作',
});

test('the brief op persists a run memo that the working brief shows with governing documents', () => {
  const t = new GoalTree(
    {
      goals: [{ id: 'g1', parent: null, name: '研究任务', evidence: [{ action: 1 }] }],
      labels: [{ action: 1, goal: 'g1', why: '用户输入' }],
    },
    {},
    [],
    'zh',
  );
  assert.deepEqual(
    t.apply(
      [{ op: 'brief', text: '阶段：1.准备 2.三轮对比(A/B_cold/B_warm/C) 3.优化' }],
      new Set([1, 2]),
    ),
    [],
  );
  assert.match(String(t.dump().labels.brief), /三轮对比/);
  const actions = [
    action(1, 'user', '请推进真实程序实验'),
    action(2, 'tool', 'Write: PROTOCOL.md'),
    action(3, 'tool', 'SpawnAgent: 开子 Agent c_r1'),
  ];
  const facts: ActionFacts[] = [
    { writes: [], reads: [], outlines: [] },
    { writes: ['exp/PROTOCOL.md'], reads: [], outlines: [] },
    { writes: ['exp/c/out.s', 'exp/b/out.s'], reads: [], outlines: [] },
  ];
  const content =
    '# Experiment Protocol\n\n## Arms\n- Arm A: Clang -O3\n- Arm B: Direct ASM\n- Arm C: Compiler\n\n## Phases\n1. Freeze\n2. Eval\n';
  const docs: DocumentSnapshot[] = [
    {
      action: 2,
      op: 'write',
      path: 'exp/PROTOCOL.md',
      paths: ['exp/PROTOCOL.md'],
      outline: '',
      content,
    },
  ];
  const rows = actionRows(actions, facts);
  const brief = renderWorkingBrief(t, rows, docs, 3, 3).join('\n');
  assert.match(brief, /## 运行期全局背景卡/);
  assert.match(brief, /三轮对比/);
  assert.match(brief, /exp\/PROTOCOL\.md/);
  assert.ok(brief.length <= 1600);
  const pack = buildConsolidationPack(rows, docs, 1, 3, 3);
  assert.equal(pack.documents, 1);
  assert.match(pack.text, /Arm B: Direct ASM/);
  assert.ok(extractDocDigest(content));
  t.apply([{ op: 'brief', text: null }], new Set([1]));
  assert.equal(t.dump().labels.brief, undefined);
});

test('naming large trees shows the targets with all siblings and folds distant branches', () => {
  const goals: { id: string; parent: string | null; name: string; summary: string }[] = [
    { id: 'g1', parent: null, name: '主根', summary: '进行中' },
  ];
  goals.push({ id: 'g2', parent: 'g1', name: '早期大章', summary: '已完成' });
  for (let i = 3; i < 18; i++)
    goals.push({ id: `g${i}`, parent: 'g2', name: `早期子块${i}`, summary: `结果${i}` });
  goals.push({ id: 'g20', parent: 'g1', name: '当前大章', summary: '进行中' });
  for (let i = 21; i < 29; i++)
    goals.push({ id: `g${i}`, parent: 'g20', name: `当前子块${i}`, summary: `结果${i}` });
  const L = { goals, order: [], labels: [], uncertain: [] } as WorkingLabels;
  const prev = { ...L, goals: goals.slice(0, -1) } as WorkingLabels;
  const D = {
    goals: Object.fromEntries(
      goals.slice(0, -1).map((g) => [g.id, { short: '名' + g.id, result: '好' }]),
    ),
    constraints: {},
  };
  const why = namingTodo(prev, L, D);
  assert.deepEqual(Object.keys(why.names), ['g28']);
  const md = namingTree(L, D, why, { language: 'zh' });
  assert.match(md, /\*\*g21\*\*/);
  assert.match(md, /\*\*g28\*\*/);
  assert.doesNotMatch(md, /\*\*g5\*\*/);
  assert.match(md, /已折叠/);
});

test('consolidation flattens a new single-child wrapper without actions', () => {
  const original = {
    goals: [
      { id: 'g1', parent: null, name: '根', evidence: [{ action: 1 }] },
      { id: 'g2', parent: 'g1', name: '章节', evidence: [{ action: 2 }] },
      { id: 'g3', parent: 'g2', name: '子块A', evidence: [{ action: 2 }] },
      { id: 'g4', parent: 'g2', name: '子块B', evidence: [{ action: 3 }] },
    ],
    labels: [
      { action: 1, goal: 'g1', why: 'u' },
      { action: 2, goal: 'g3', why: 'a' },
      { action: 3, goal: 'g4', why: 'b' },
    ],
    order: [],
    uncertain: [],
  } as WorkingLabels;
  const candidate = {
    ...original,
    goals: [
      ...original.goals.slice(0, 3),
      { id: 'g5', parent: 'g2', name: '硬凑空壳', evidence: [{ action: 3 }] },
      { id: 'g4', parent: 'g5', name: '子块B', evidence: [{ action: 3 }] },
    ],
    order: [{ before: 'g3', after: 'g5', why: 'seq' }],
  } as WorkingLabels;
  const actions = [
    action(1, 'user', 'hi'),
    action(2, 'tool', 'Bash: a'),
    action(3, 'tool', 'Bash: b'),
  ];
  const { labels, violations } = sanitizeSubtree('g2', original, candidate, {}, actions, () => '');
  assert.deepEqual(violations, []);
  assert.ok(!labels.goals.some((g) => g.id === 'g5'));
  assert.equal(labels.goals.find((g) => g.id === 'g4')!.parent, 'g2');
  assert.equal(labels.order[0]!.after, 'g4');
});

const twoRoots = {
  goals: [
    { id: 'g1', parent: null, name: '根一', evidence: [{ action: 1 }] },
    { id: 'g2', parent: 'g1', name: '章节A', evidence: [{ action: 2 }] },
    { id: 'g3', parent: 'g1', name: '章节B', evidence: [{ action: 4 }] },
    { id: 'g9', parent: null, name: '根二', evidence: [{ action: 5 }] },
  ],
  labels: [
    { action: 1, goal: 'g1', why: 'u' },
    { action: 2, goal: 'g2', why: 'a' },
    { action: 3, goal: 'g2', why: 'b' },
    { action: 4, goal: 'g3', why: 'c' },
    { action: 5, goal: 'g9', why: 'u' },
    { action: 6, goal: 'g1', why: '汇报' },
    { action: 7, goal: 'g9', why: '汇报' },
  ],
  order: [],
  uncertain: [],
} as WorkingLabels;
const twoRootActions = [
  action(1, 'user', '做一'),
  action(2, 'tool', 'Bash: a'),
  action(3, 'tool', 'Bash: b'),
  action(4, 'tool', 'Bash: c'),
  action(5, 'user', '做二'),
  action(6, 'assistant', '一做完了'),
  action(7, 'assistant', '二做完了'),
];
const relabel = (L: WorkingLabels, moves: Record<number, string>) =>
  ({
    ...L,
    labels: L.labels.map((l) => ({ ...l, goal: moves[l.action as number] ?? l.goal })),
  }) as WorkingLabels;

test('consolidation must fix old issues inside its subtree but not old ones elsewhere', () => {
  const check = (candidate: WorkingLabels) =>
    sanitizeSubtree('g1', twoRoots, candidate, {}, twoRootActions, () => '', 'zh').violations;
  assert.deepEqual(check(relabel(twoRoots, { 6: 'g2' })), []);
  const kept = check(twoRoots);
  assert.equal(kept.length, 1);
  assert.match(kept[0]!, /根目标上直接挂了这些动作：\[6\]/);
  const added = check(relabel(twoRoots, { 6: 'g2', 3: 'g1' }));
  assert.equal(added.length, 1);
  assert.match(added[0]!, /根目标上直接挂了这些动作：\[3\]/);
});

test('consolidation lists the old hard issues of its subtree in the first request', async () => {
  const { provider, requests } = fake([
    ops({ op: 'label', action: 6, goal: 'g2', why: '汇报章节A的结果' }),
  ]);
  const facts = twoRootActions.map(() => ({ writes: [], reads: [], outlines: [] }));
  const out = await runReorg(
    { goal: 'g1', mode: 'skeleton', reason: '测试' },
    {
      labels: twoRoots,
      state: {},
      used: [],
      boxes: {},
      actions: twoRootActions,
      rows: actionRows(twoRootActions, facts),
      line: (n) => twoRootActions[n - 1]!.description,
      intents: new Map(),
      documents: [],
      last: true,
    },
    { provider, maxOutputTokens: 1000, definition: '# 定义', ops: '# 操作' },
    context,
  );
  const prompt = String(requests[0]!.messages.at(-1)!.content);
  assert.match(prompt, /程序检查在这棵子树里已发现的问题[\s\S]*根目标上直接挂了这些动作：\[6\]/);
  assert.doesNotMatch(prompt, /\[6,7\]|\[7\]/);
  assert.equal(requests.length, 1);
  assert.equal(out.record.rolledBack, false);
  assert.equal(out.labels.labels.find((l) => l.action === 6)!.goal, 'g2');
});

test('names accept thousands separators and ratios but still reject paths', () => {
  const L = {
    goals: [
      { id: 'g1', parent: null, name: '跑实验', summary: '共 1,158 条观测，公开评测 172/172 通过' },
    ],
    order: [],
    labels: [],
    uncertain: [],
  } as WorkingLabels;
  const why = namingTodo(undefined, L, emptyDisplay());
  const answer = (result: string) => ({
    names: { g1: '跑实验' },
    also: {},
    results: { g1: result },
  });
  const check = (result: string) =>
    checkNames(answer(result), L, emptyDisplay(), why, undefined, 'zh-CN').issues;
  assert.deepEqual(check('1158条观测172/172过'), []);
  assert.ok(check('见 src/main.py').some((x) => x.includes('路径或文件名')));
});

test('a tidy list of parallel leaves is recognized from topology alone', () => {
  const kids = new Map([['g1', ['g2', 'g3', 'g4', 'g5']]]);
  const count = (o: Record<string, number>) => new Map(Object.entries(o));
  assert.equal(isCleanLeafLoop('g1', kids, count({ g2: 0, g3: 1, g4: 0, g5: 0 })), true);
  assert.equal(isCleanLeafLoop('g1', kids, count({ g2: 0, g3: 3, g4: 0, g5: 0 })), false);
  assert.equal(isCleanLeafLoop('g1', new Map([['g1', ['g2', 'g3']]]), new Map()), false);
});

test('document digests keep the leading sections', () => {
  const doc =
    '# 总纲\n' +
    Array.from({ length: 20 }, (_, i) => `- 前言条目${i}\n`).join('') +
    '# 第二部分\n- 细节\n';
  const digest = extractDocDigest(doc, 2000);
  assert.match(digest, /总纲/);
  assert.match(digest, /第二部分/);
});

test('the folded tree archives superseded roots, folds quiet subtrees and reopens on request', () => {
  const tree = new GoalTree(
    {
      goals: [
        { id: 'g1', parent: null, name: '旧任务' },
        { id: 'g2', parent: 'g1', name: '旧任务的一步' },
        { id: 'g3', parent: null, name: '新任务' },
        { id: 'g4', parent: 'g3', name: '早期一块' },
        { id: 'g6', parent: 'g4', name: '早期细节' },
        { id: 'g5', parent: 'g3', name: '当前一块' },
      ],
      labels: [
        { action: 1, goal: 'g1', why: 'u' },
        ...Array.from({ length: 9 }, (_, i) => ({ action: i + 2, goal: 'g2', why: 'a' })),
        { action: 11, goal: 'g3', why: 'u' },
        { action: 12, goal: 'g6', why: 'a' },
        { action: 13, goal: 'g6', why: 'a' },
        ...Array.from({ length: 7 }, (_, i) => ({ action: i + 14, goal: 'g4', why: 'a' })),
        ...Array.from({ length: 6 }, (_, i) => ({ action: i + 95, goal: 'g5', why: 'a' })),
      ],
    },
    { g4: { progress: '早期完成' } },
    [],
    'zh',
  );
  const folded = renderCompactTree(tree, new Map(), 101, 36);
  assert.match(folded.text, /^- \*\*g1\*\* 旧任务 \[已归档根目标，含 1 个子目标，动作 1–10\]$/mu);
  assert.match(
    folded.text,
    /^ {2}- \*\*g4\*\* 早期一块 \[已折叠 1 个子目标，动作 12–20\]｜说明：早期完成$/mu,
  );
  assert.match(folded.text, /^ {2}- \*\*g5\*\* 当前一块\n {4}直接动作 6 个：95–100$/mu);
  assert.deepEqual([...folded.visible].sort(), ['g1', 'g3', 'g4', 'g5']);
  assert.deepEqual([...folded.coldRoots], ['g1']);

  assert.deepEqual(tree.apply([{ op: 'reopen', id: 'g4' }], new Set([100])), []);
  assert.deepEqual(tree.dump().labels.reopened, { g4: 100 });
  const reopened = renderCompactTree(tree, new Map(), 101, 36);
  assert.match(reopened.text, /\*\*g4\*\* 早期一块\n.*\n {4}直接动作 7 个：14–20/u);
  assert.ok(reopened.visible.has('g6'));
});

/** Batch 2 of a 45-action run: action 2 has been pending since batch 1. */
function pendingRun() {
  const actions = [
    action(1, 'user', '帮我整理数据'),
    ...Array.from({ length: 44 }, (_, i) => action(i + 2, 'tool', `Bash: step ${i + 2}`)),
  ];
  const labels = {
    goals: [
      { id: 'g1', parent: null, name: '整理数据', summary: '', evidence: [{ action: 1 }] },
      { id: 'g2', parent: 'g1', name: '跑整理脚本', summary: '', evidence: [{ action: 2 }] },
    ],
    order: [],
    labels: [
      { action: 1, goal: 'g1', why: '用户布置任务' },
      { action: 2, goal: 'g2', why: '先归这里', pending: '等脚本结果' },
      ...Array.from({ length: 27 }, (_, i) => ({ action: i + 3, goal: 'g2', why: '整理' })),
    ],
    uncertain: [],
    brief: '阶段：整理、汇总',
    user_turns: [{ action: 1, decision: 'new_root', root: 'g1', why: '' }],
  } as WorkingLabels;
  const progress = { g1: { progress: '进行中' }, g2: { progress: '进行中' } };
  return { actions, previous: { state: { labels, progress, used: ['g1', 'g2'] } } };
}

test('an expired pending label is flagged in batch.md and settled after labeling', async () => {
  const { actions, previous } = pendingRun();
  const model = fake([ops({ op: 'label', action: '30-45', goal: 'g2', why: '继续整理' })]);
  const result = await analyzeGoalBatch(actions, eventsOf(actions), context, {
    k: 2,
    from: 30,
    last: false,
    previous,
    labeler: {
      provider: model.provider,
      system,
      maxOutputTokens: 100,
      effort: 'high',
      retryDelayMs: 0,
    },
  });
  assert.equal(result.accepted, true, result.issues.join('\n'));
  assert.equal(model.requests[0]!.effort, 'high');
  assert.match(result.view, /动作 2 暂标 g2，在等：等脚本结果【已到期/u);
  assert.match(result.view, /## 运行期全局背景卡[\s\S]*阶段：整理、汇总/u);
  assert.match(result.view, /近期活跃分支完整展开/u);
  assert.deepEqual(result.settled, [2]);
  assert.equal(result.state.labels.labels.find((l) => l.action === 2)!.pending, undefined);
  assert.deepEqual(
    (result.state.labels.reorg_state as { auto_settled: number[] }).auto_settled,
    [2],
  );
  assert.deepEqual(result.diff.pending, []);
  assert.deepEqual(result.reorgs, []);
});

/** A quiet chapter g2 with six flat children after batch 1 (actions 1–25). */
function crowdedRun() {
  const actions = [
    action(1, 'user', '整理数据并汇报'),
    ...Array.from({ length: 59 }, (_, i) => action(i + 2, 'tool', `Bash: step ${i + 2}`)),
  ];
  const spans: [string, string, number, number][] = [
    ['g10', 'g3', 2, 3],
    ['g11', 'g3', 4, 5],
    ['g4', 'g2', 6, 9],
    ['g5', 'g2', 10, 13],
    ['g6', 'g2', 14, 17],
    ['g7', 'g2', 18, 21],
    ['g8', 'g2', 22, 25],
  ];
  const labels = {
    goals: [
      { id: 'g1', parent: null, name: '整理数据并汇报', evidence: [{ action: 1 }] },
      { id: 'g2', parent: 'g1', name: '整理数据', evidence: [{ action: 2 }] },
      { id: 'g3', parent: 'g2', name: '第一块', evidence: [{ action: 2 }] },
      ...spans.map(([id, parent, from]) => ({
        id,
        parent,
        name: '块' + id,
        evidence: [{ action: from }],
      })),
    ],
    order: [],
    labels: [
      { action: 1, goal: 'g1', why: '用户布置任务' },
      ...spans.flatMap(([id, , from, to]) =>
        Array.from({ length: to - from + 1 }, (_, i) => ({
          action: from + i,
          goal: id,
          why: '做',
        })),
      ),
    ],
    uncertain: [],
  } as WorkingLabels;
  const ids = ['g1', 'g2', 'g3', ...spans.map(([id]) => id)];
  const progress = Object.fromEntries(ids.map((id) => [id, { progress: '完成' }]));
  const labeler = fake([
    ops(
      {
        op: 'add',
        id: 'g12',
        parent: 'g1',
        name: '写汇报',
        summary: '',
        progress: '进行中',
        evidence: [{ action: 26 }],
      },
      { op: 'label', action: '26-60', goal: 'g12', why: '写汇报' },
    ),
  ]);
  return { actions, previous: { state: { labels, progress, used: ids } }, labeler };
}

test('a quiet crowded chapter is consolidated in one tool-free call', async () => {
  const { actions, previous, labeler } = crowdedRun();
  const reorganizer = fake([
    ops(
      {
        op: 'add',
        id: 'g13',
        parent: 'g2',
        name: '准备三块',
        summary: '收在一起的第二到第四块',
        progress: '完成',
        evidence: [{ action: 6 }],
      },
      { op: 'set', id: 'g4', parent: 'g13' },
      { op: 'set', id: 'g5', parent: 'g13' },
      { op: 'set', id: 'g6', parent: 'g13' },
      { op: 'change', change: '收拢平铺的三块', targets: ['g13'], why: '同一子目的' },
    ),
  ]);
  const transcripts: { system?: string; prompt?: string }[] = [];
  const result = await analyzeGoalBatch(actions, eventsOf(actions), context, {
    k: 2,
    from: 26,
    last: false,
    previous,
    labeler: { provider: labeler.provider, system, maxOutputTokens: 100, retryDelayMs: 0 },
    reorganizer: {
      provider: reorganizer.provider,
      maxOutputTokens: 100,
      effort: 'high',
      definition: '# 定义',
      ops: '# 操作',
      retryDelayMs: 0,
    },
    async onReorg(_record, transcript) {
      transcripts.push(transcript);
    },
  });
  assert.equal(result.accepted, true, result.issues.join('\n'));
  assert.equal(result.reorgs.length, 1);
  const [reorg] = result.reorgs;
  assert.equal(reorg!.goal, 'g2');
  assert.equal(reorg!.mode, 'action');
  assert.equal(reorg!.rolledBack, false);
  assert.deepEqual([...reorg!.changedGoals!].sort(), ['g13', 'g4', 'g5', 'g6']);
  assert.equal(reorganizer.requests[0]!.effort, 'high');
  assert.match(transcripts[0]!.prompt!, /^触发原因：子树已静默且同层平铺 6 个子目标。/u);
  assert.match(transcripts[0]!.prompt!, /<file name="subtree.md">\n# 要整理的子树：g2/u);
  assert.match(transcripts[0]!.system!, /<file name="GOAL_DEFINITION.md">\n# 定义\n<\/file>/u);
  const goals = new Map(result.state.labels.goals.map((g) => [g.id, g]));
  assert.equal(goals.get('g4')!.parent, 'g13');
  const nodes = (
    result.state.labels.reorg_state as { nodes: Record<string, Record<string, number>> }
  ).nodes;
  assert.equal(nodes.g2!.act_count, 24);
  assert.equal(nodes.g2!.n_kids, 4);
  assert.equal(nodes.g2!.reorg_count, 1);
  assert.ok(result.state.used.includes('g13'));
  assert.ok(result.snapshot.goals.some((g) => g.id === 's/g13'));
  assert.ok(result.changes.some((c) => c.change === '收拢平铺的三块'));
});

test('a consolidation that touches the outside gets one fix round, then rolls back', async () => {
  const { actions, previous, labeler } = crowdedRun();
  const outside = ops({ op: 'set', id: 'g12', name: '改了外面' });
  const reorganizer = fake([outside, outside]);
  const result = await analyzeGoalBatch(actions, eventsOf(actions), context, {
    k: 2,
    from: 26,
    last: false,
    previous,
    labeler: { provider: labeler.provider, system, maxOutputTokens: 100, retryDelayMs: 0 },
    reorganizer: {
      provider: reorganizer.provider,
      maxOutputTokens: 100,
      definition: '# 定义',
      ops: '# 操作',
      retryDelayMs: 0,
    },
  });
  const [reorg] = result.reorgs;
  assert.equal(reorg!.rolledBack, true);
  assert.equal(reorg!.fixRound, true);
  assert.ok(reorg!.violations!.includes('子树外的节点 g12 被修改了 parent 或 name'));
  assert.match(
    reorganizer.requests[1]!.messages.at(-1)!.content,
    /^程序执行并检查你的操作后发现以下问题/u,
  );
  assert.equal(result.state.labels.goals.find((g) => g.id === 'g12')!.name, '写汇报');
  assert.equal(result.state.labels.reorg_state, undefined);
});

test('naming answers at low effort and fixes at medium; routine constraint evidence waits', async () => {
  const L = {
    goals: [{ id: 'g1', parent: null, name: '整理数据', summary: '数据已整理' }],
    constraints: [{ id: 'c1', parent: 'g1', name: '不打扰用户', evidence: [{ action: 1 }] }],
    order: [],
    labels: [{ action: 1, goal: 'g1', why: 'u' }],
    uncertain: [],
  } as WorkingLabels;
  const model = fake([
    '```json\n' +
      JSON.stringify({
        names: { g1: '整理所有的原始数据', c1: '不打扰' },
        results: { g1: '已整理', c1: '' },
      }) +
      '\n```',
    '```json\n' +
      JSON.stringify({
        names: { g1: '整理数据', c1: '不打扰' },
        results: { g1: '已整理', c1: '' },
      }) +
      '\n```',
  ]);
  const options = {
    provider: model.provider,
    spec: '# NAMES',
    maxOutputTokens: 100,
    retryDelayMs: 0,
  };
  const named = await nameBatch(undefined, L, emptyDisplay(), options, context);
  assert.equal(named.fixRound, true);
  assert.deepEqual(named.issues, []);
  assert.deepEqual(
    model.requests.map((r) => r.effort),
    ['low', 'medium'],
  );
  const later = {
    ...L,
    constraints: [{ ...L.constraints![0]!, evidence: [{ action: 1 }, { action: 5 }] }],
  } as WorkingLabels;
  const display = {
    goals: { g1: { short: '整理数据', result: '已整理' } },
    constraints: { c1: { short: '不打扰', result: '一直遵守' } },
  };
  const quiet = fake([]);
  const skipped = await nameBatch(
    L,
    later,
    display,
    { ...options, provider: quiet.provider },
    context,
  );
  assert.deepEqual(skipped.todo, { names: {}, results: {} });
  assert.equal(quiet.requests.length, 0);
});

test('a model call that exceeds its time limit is retried in a fresh conversation', async () => {
  let attempts = 0;
  const provider: ModelProvider = {
    async generate(_request, run) {
      if (++attempts === 1)
        return new Promise((_, reject) =>
          run.signal.addEventListener('abort', () => reject(run.signal.reason as Error)),
        );
      return { content: 'ok', inputTokens: 1, outputTokens: 1 };
    },
  };
  const calls = modelCaller(provider, context, 2, 0, 20);
  const response = await calls.once({
    maxOutputTokens: 5,
    messages: [{ role: 'user', content: 'x' }],
  });
  assert.equal(response.content, 'ok');
  assert.match(calls.errors[0]!, /timed out/);
});

test('document facts rebuild files, outlines and snapshots from Claude Code and Codex calls', () => {
  let id = 0;
  const event = (kind: TraceEvent['kind'], extra: Partial<TraceEvent>): TraceEvent => ({
    schemaVersion: '0.1',
    id: 'e' + ++id,
    sessionId: 's',
    agentId: 'main',
    turnId: 't',
    kind,
    source,
    ...extra,
  });
  const call = (name: string, input: unknown, output: string, isError = false) => {
    const callId = 'c' + id;
    return [
      event('tool-call', { toolCallId: callId, payload: { name, input } as never }),
      event('tool-result', { toolCallId: callId, text: output, payload: { output, isError } }),
    ];
  };
  const plan = '# 方案\n\n## 目标\n- 做 A\n- 做 B\n';
  for (const file_path of [
    'docs/PLAN.md',
    'docs\\PLAN.md',
    '.\\docs\\PLAN.md',
    'docs\\other\\..\\PLAN.md',
  ]) {
    const windows = [
      event('user-message', { text: '更新方案' }),
      ...call('Write', { file_path: 'C:\\work\\docs\\PLAN.md', content: plan }, 'ok'),
      ...call('Edit', { file_path, old_string: '做 B', new_string: '做 C' }, 'ok'),
    ];
    const updated = documentFacts(windows, groupActions(windows), 'C:\\work', 'zh');
    assert.equal(updated.documents[0]!.path, 'docs/PLAN.md');
    assert.equal(updated.documents[1]!.content, plan.replace('做 B', '做 C'));
  }
  const claude = [
    event('user-message', { text: '写一份方案' }),
    ...call('Write', { file_path: '/work/docs/PLAN.md', content: plan }, 'ok'),
    ...call(
      'Edit',
      {
        file_path: '/work/docs/PLAN.md',
        old_string: '- 做 B',
        new_string: '- 做 B\n\n## 风险\n- 时间不够',
      },
      'ok',
    ),
    ...call(
      'Read',
      { file_path: '/work/docs/NOTES.md' },
      '1\t# 笔记\n2\t\n3\t## 发现\n4\t- 数据有缺口，需要补采\n5\t- 第二条发现\n',
    ),
    ...call(
      'Bash',
      {
        command:
          "cat <<'EOF' > /work/out/report.md\n# 报告\n\n## 结论\n- 方案可行，按计划推进\nEOF",
      },
      '',
    ),
    ...call(
      'Bash',
      { command: 'sed -n 1,80p /work/docs/PLAN.md' },
      '# 方案\n\n## 目标\n- 做 A\n- 做 B\n\n## 风险\n- 时间不够\n',
    ),
    ...call('Write', { file_path: '/work/bad.md', content: '# 坏掉的写入' }, 'denied', true),
  ];
  const actions = groupActions(claude);
  const { facts, documents } = documentFacts(claude, actions, '/work', 'zh');
  assert.deepEqual(
    facts.map((f) => [f.writes, f.reads, f.outlines]),
    [
      [[], [], []],
      [['docs/PLAN.md'], [], ['写 `PLAN.md`：方案 ｜ §目标']],
      [['docs/PLAN.md'], [], ['写 `PLAN.md`：方案 ｜ §目标, §风险']],
      [[], ['docs/NOTES.md'], ['读 `NOTES.md`：笔记 ｜ §发现']],
      [
        ['out/report.md'],
        ['docs/PLAN.md'],
        ['写 `report.md`：报告 ｜ §结论', '读 `PLAN.md`：方案 ｜ §目标, §风险'],
      ],
      [['bad.md'], [], []],
    ],
  );
  assert.deepEqual(
    documents.map((d) => [d.action, d.op, d.path]),
    [
      [2, 'write', 'docs/PLAN.md'],
      [3, 'write', 'docs/PLAN.md'],
      [4, 'read', 'docs/NOTES.md'],
      [5, 'write', 'out/report.md'],
      [5, 'read', 'docs/PLAN.md'],
    ],
  );
  assert.ok(documents[1]!.content.includes('## 风险'));
  assert.ok(!documents[2]!.content.includes('1\t'), 'Read line numbers are removed');

  id = 100;
  const codex = [
    ...call(
      'apply_patch',
      '*** Begin Patch\n*** Add File: /work/src/notes.md\n+# 记录\n+## 步骤\n+- 一\n*** End Patch',
      'Success',
    ),
    ...call(
      'exec_command',
      { cmd: 'cat /work/src/notes.md' },
      'Chunk ID: 1\nWall time: 0.1s\nProcess exited with code 0\nOutput:\n# 记录\n## 步骤\n- 一，然后是二，最后是三\n',
    ),
  ];
  const codexFacts = documentFacts(codex, groupActions(codex), '/work', 'zh');
  assert.deepEqual(
    codexFacts.facts.map((f) => [f.writes, f.reads, f.outlines]),
    [
      [['src/notes.md'], [], ['写 `notes.md`：记录 ｜ §步骤']],
      [[], ['src/notes.md'], ['读 `notes.md`：记录 ｜ §步骤']],
    ],
  );
  assert.ok(!codexFacts.documents[1]!.content.includes('Wall time'));

  const moved = call(
    'apply_patch',
    '*** Begin Patch\n*** Update File: /work/draft.md\n*** Move to: /work/slides.md\n@@\n-# Draft\n+# Slides\n*** End Patch',
    'Success',
  );
  const result = documentFacts(moved, groupActions(moved), '/work', 'en');
  assert.deepEqual(result.facts[0]!.writes, ['slides.md']);
  assert.equal(result.documents[0]!.path, 'slides.md');
  assert.equal(result.documents[0]!.content, '# Slides');

  const mixed = [
    'await tools.apply_patch("*** Begin Patch\\n*** Add File: a.md\\n+A\\n*** End Patch");',
    'const patch = "*** Begin Patch\\n*** Add File: b.md\\n+B\\n*** End Patch";',
    'await tools.apply_patch(patch);',
  ].join('\n');
  const mixedEvents = call('exec', mixed, 'Success');
  const mixedResult = documentFacts(mixedEvents, groupActions(mixedEvents), '/work', 'en');
  assert.deepEqual(mixedResult.facts[0]!.writes, ['a.md', 'b.md']);
  assert.equal(execCall(mixed).label, 'a.md / b.md');

  const move = '*** Update File: draft.md\n*** Move to: slides.md\n@@\n-# Draft\n+# Slides';
  const code =
    'await tools.apply_patch(' +
    JSON.stringify('*** Begin Patch\n' + move + '\n*** End Patch') +
    ')';
  const combined = call('exec', [code, mixed, code].join(';\n'), 'Success');
  const combinedResult = documentFacts(combined, groupActions(combined), '/work', 'en');
  assert.deepEqual(combinedResult.facts[0]!.writes, ['slides.md', 'a.md', 'b.md']);

  const history = [
    ...call('apply_patch', '*** Add File: slides.md\n+# Unrelated\n*** End Patch', 'Success'),
    ...call('apply_patch', '*** Delete File: slides.md\n*** End Patch', 'Success'),
    ...call(
      'apply_patch',
      '*** Add File: draft.md\n+# Draft\n+Keep this line\n*** End Patch',
      'Success',
    ),
    ...call('exec', code, 'Success'),
  ];
  const replay = documentFacts(history, groupActions(history), '/work', 'en');
  assert.equal(execCall(code).label, 'slides.md');
  assert.deepEqual(replay.facts.at(-1)!.writes, ['slides.md']);
  const latest = replay.documents.at(-1)!;
  assert.equal(latest.path, 'slides.md');
  assert.match(latest.content, /Keep this line/);
  assert.match(latest.content, /# Slides/);
  assert.doesNotMatch(latest.content, /Unrelated/);
});

test('labeling operations cannot put a locked root under another goal', () => {
  const tree = new GoalTree(
    {
      goals: [
        { id: 'g1', parent: null, name: '开发模块' },
        { id: 'g2', parent: 'g1', name: '写代码' },
        { id: 'g3', parent: null, name: '做网页插件' },
      ],
    },
    {},
    [],
    'zh',
  );
  tree.lockedRoots.add('g1');
  tree.lockedRoots.add('g3');
  const errors = tree.apply(
    [
      { op: 'set', id: 'g3', parent: 'g2' },
      { op: 'merge', from: 'g3', into: 'g1' },
      { op: 'delete', id: 'g3' },
      { op: 'set', id: 'g2', name: '写核心代码' },
    ],
    new Set([1]),
  );
  assert.equal(errors.length, 3);
  assert.match(errors[0]!, /g3 是用户交代的根目标/u);
  assert.equal(tree.goals.get('g3')!.parent, null);
  assert.equal(tree.goals.get('g2')!.name, '写核心代码');
});

test('sanitizeSubtree lifts cross-level order edges to sibling containers without cycles or redundancy', () => {
  const actions = Array.from({ length: 12 }, (_, i) => action(i + 1, 'tool', `step ${i + 1}`));
  const before: WorkingLabels = {
    goals: [
      { id: 'g1', parent: null, name: '串联全流程', evidence: [{ action: 1 }] },
      { id: 'g2', parent: 'g1', name: '核对命令', evidence: [{ action: 1 }] },
      { id: 'g3', parent: 'g1', name: '配置示例', evidence: [{ action: 3 }] },
      { id: 'g4', parent: 'g1', name: '认证提示', evidence: [{ action: 5 }] },
      { id: 'g5', parent: 'g1', name: '沿用系统配置', evidence: [{ action: 7 }] },
      { id: 'g6', parent: 'g1', name: '端到端验证', evidence: [{ action: 9 }] },
    ],
    order: [
      { before: 'g2', after: 'g3', why: '定方案后再配置' },
      { before: 'g3', after: 'g4', why: '先写示例再补报错' },
      { before: 'g4', after: 'g5', why: '改为沿用系统配置' },
      { before: 'g5', after: 'g6', why: '配好再验证' },
      { before: 'g2', after: 'g6', why: '冗余跨跳边' },
    ],
    labels: [
      { action: 1, goal: 'g2', why: 'a' },
      { action: 3, goal: 'g3', why: 'a' },
      { action: 5, goal: 'g4', why: 'a' },
      { action: 7, goal: 'g5', why: 'a' },
      { action: 9, goal: 'g6', why: 'a' },
    ],
    uncertain: [],
  };
  const candidate: WorkingLabels = {
    ...before,
    goals: [
      { id: 'g1', parent: null, name: '串联全流程', evidence: [{ action: 1 }] },
      { id: 'g2', parent: 'g1', name: '核对命令', evidence: [{ action: 1 }] },
      { id: 'g7', parent: 'g1', name: '配置模型服务', evidence: [{ action: 3 }] },
      { id: 'g3', parent: 'g7', name: '配置示例', evidence: [{ action: 3 }] },
      { id: 'g4', parent: 'g7', name: '认证提示', evidence: [{ action: 5 }] },
      { id: 'g5', parent: 'g7', name: '沿用系统配置', evidence: [{ action: 7 }] },
      { id: 'g6', parent: 'g1', name: '端到端验证', evidence: [{ action: 9 }] },
    ],
  };
  const state = Object.fromEntries(
    candidate.goals.map((g) => [g.id as string, { progress: 'ok' }]),
  );
  const res = sanitizeSubtree('g1', before, candidate, state, actions, (n) => `step ${n}`);
  assert.deepEqual(res.violations, []);
  const pairs = (res.labels.order ?? []).map((o) => `${String(o.before)}>${String(o.after)}`);
  assert.ok(pairs.includes('g2>g7'));
  assert.ok(pairs.includes('g7>g6'));
  assert.ok(pairs.includes('g3>g4'));
  assert.ok(pairs.includes('g4>g5'));
});

test('sortedIds keeps order-connected sibling chains contiguous alongside standalone siblings', () => {
  const tree = new GoalTree({
    goals: [
      { id: 'g1', parent: null, name: '根' },
      { id: 'a', parent: 'g1', name: '链头' },
      { id: 'x', parent: 'g1', name: '中间独立问答' },
      { id: 'b', parent: 'g1', name: '链中' },
      { id: 'c', parent: 'g1', name: '链尾' },
    ],
    order: [
      { before: 'a', after: 'b', why: '先后' },
      { before: 'b', after: 'c', why: '先后' },
    ],
    labels: [
      { action: 2, goal: 'a', why: '1' },
      { action: 5, goal: 'x', why: '2' },
      { action: 8, goal: 'b', why: '3' },
      { action: 12, goal: 'c', why: '4' },
    ],
  });
  assert.deepEqual(tree.sortedIds(), ['g1', 'a', 'b', 'c', 'x']);
});

test('planReorgs consolidates flat leaf roots in action mode while skipping clean inner leaf loops', () => {
  const actions: Action[] = [
    action(1, 'user', '批量抓取页面后再识别截图标题'),
    ...Array.from({ length: 109 }, (_, i) => action(i + 2, 'tool', `Bash: step ${i + 2}`)),
  ];
  actions[50] = action(51, 'user', '现在识别截图标题并整理成文档');
  const loopKids = Array.from({ length: 8 }, (_, i) => ({
    id: `l${i + 1}`,
    parent: 'g_loop',
    name: `抓第${i + 1}页`,
    evidence: [{ action: 2 + i * 5 }],
  }));
  const flatRootKids = Array.from({ length: 9 }, (_, i) => ({
    id: `r${i + 1}`,
    parent: 'g_flat',
    name: `步骤${i + 1}`,
    evidence: [{ action: 52 + i * 6 }],
  }));
  const labels: WorkingLabels = {
    goals: [
      { id: 'g1', parent: null, name: '抓取课件', evidence: [{ action: 1 }] },
      { id: 'g_loop', parent: 'g1', name: '逐页抓取保存', evidence: [{ action: 2 }] },
      ...loopKids,
      { id: 'g_flat', parent: null, name: '识别截图标题', evidence: [{ action: 51 }] },
      ...flatRootKids,
    ],
    order: [],
    labels: [
      { action: 1, goal: 'g1', why: 'u' },
      ...Array.from({ length: 49 }, (_, i) => ({
        action: i + 2,
        goal: `l${Math.min(8, Math.floor(i / 6) + 1)}`,
        why: 'loop',
      })),
      { action: 51, goal: 'g_flat', why: 'u' },
      ...Array.from({ length: 59 }, (_, i) => ({
        action: i + 52,
        goal: `r${Math.min(9, Math.floor(i / 6) + 1)}`,
        why: 'flat',
      })),
    ],
    uncertain: [],
  };

  // Mid-run while g_flat is still active: neither g_loop (clean inner loop) nor active g_flat fires.
  assert.deepEqual(planReorgs(labels, actionRows(actions), 110, 80, false), []);

  // At session end: g_flat consolidates in action mode; g_loop remains untouched.
  const endPlans = planReorgs(labels, actionRows(actions), 110, 80, true);
  assert.deepEqual(
    endPlans.map((p) => [p.goal, p.mode]),
    [['g_flat', 'action']],
  );

  // Mid-run once a subsequent root has pushed g_flat past quietWindow (32+ actions): g_flat consolidates without waiting for session end.
  const extendedActions: Action[] = [
    ...actions,
    action(111, 'user', '继续整理下一份材料'),
    ...Array.from({ length: 34 }, (_, i) => action(112 + i, 'tool', `Bash: next ${i}`)),
  ];
  const extendedLabels: WorkingLabels = {
    ...labels,
    goals: [
      ...labels.goals,
      { id: 'g_next', parent: null, name: '整理下一份', evidence: [{ action: 111 }] },
      { id: 'n1', parent: 'g_next', name: '读取材料', evidence: [{ action: 112 }] },
    ],
    labels: [
      ...labels.labels,
      { action: 111, goal: 'g_next', why: 'u' },
      ...Array.from({ length: 34 }, (_, i) => ({ action: 112 + i, goal: 'n1', why: 'next' })),
    ],
  };
  const quietPlans = planReorgs(extendedLabels, actionRows(extendedActions), 145, 110, false);
  assert.deepEqual(
    quietPlans.map((p) => [p.goal, p.mode]),
    [['g_flat', 'action']],
  );
});

test('sanitizeSubtree flattens a redundant full-wrap shell around all children of a container', () => {
  const actions = [
    action(1, 'user', '识别标题'),
    action(2, 'tool', 'Read sample'),
    action(3, 'tool', 'Run OCR'),
    action(4, 'tool', 'Write doc'),
  ];
  const before: WorkingLabels = {
    goals: [
      { id: 'g1', parent: null, name: '识别标题', evidence: [{ action: 1 }] },
      { id: 'g2', parent: 'g1', name: '抽样检查', evidence: [{ action: 2 }] },
      { id: 'g3', parent: 'g1', name: '全量识别', evidence: [{ action: 3 }] },
      { id: 'g4', parent: 'g1', name: '生成文档', evidence: [{ action: 4 }] },
    ],
    order: [
      { before: 'g2', after: 'g3', why: '先抽样后全量' },
      { before: 'g3', after: 'g4', why: '识别后写文档' },
    ],
    labels: [
      { action: 1, goal: 'g1', why: 'u' },
      { action: 2, goal: 'g2', why: 'a' },
      { action: 3, goal: 'g3', why: 'b' },
      { action: 4, goal: 'g4', why: 'c' },
    ],
    uncertain: [],
  };
  const candidate: WorkingLabels = {
    ...before,
    goals: [
      { id: 'g1', parent: null, name: '识别标题', evidence: [{ action: 1 }] },
      { id: 'g5', parent: 'g1', name: '全部流程套壳', evidence: [{ action: 2 }] },
      { id: 'g2', parent: 'g5', name: '抽样检查', evidence: [{ action: 2 }] },
      { id: 'g3', parent: 'g5', name: '全量识别', evidence: [{ action: 3 }] },
      { id: 'g4', parent: 'g5', name: '生成文档', evidence: [{ action: 4 }] },
    ],
  };
  const state = Object.fromEntries(
    candidate.goals.map((g) => [g.id as string, { progress: 'ok' }]),
  );
  const res = sanitizeSubtree('g1', before, candidate, state, actions, (n) => `step ${n}`);
  assert.deepEqual(res.violations, []);
  assert.ok(!res.labels.goals.some((g) => g.id === 'g5'));
  assert.deepEqual(
    res.labels.goals.filter((g) => g.parent === 'g1').map((g) => g.id),
    ['g2', 'g3', 'g4'],
  );
  const pairs = (res.labels.order ?? []).map((o) => `${String(o.before)}>${String(o.after)}`);
  assert.deepEqual(pairs, ['g2>g3', 'g3>g4']);
});

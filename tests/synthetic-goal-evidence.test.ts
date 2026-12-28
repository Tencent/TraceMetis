import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  checkGoals,
  labelsToSnapshot,
  parseGoalSnapshot,
  reviewInputs,
  type SessionStageContext,
  type TraceEvent,
  type WorkingLabels,
} from '@tracemetis/core';
import { groupActions } from '@tracemetis/trajectory';

// Synthetic observed events and hand-labelled oracle. These tests exercise the deterministic
// pipeline; they do not measure whether a model independently discovers the oracle.
const context: SessionStageContext = {
  runId: 'synthetic',
  sessionId: 's',
  revision: 1,
  locale: 'en',
  signal: new AbortController().signal,
  budget: { maxModelCalls: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRepairRounds: 0 },
};
function event(id: string, kind: TraceEvent['kind'], rest: Partial<TraceEvent> = {}): TraceEvent {
  return {
    schemaVersion: '0.1',
    id,
    sessionId: 's',
    agentId: 'main',
    kind,
    source: { uri: 'synthetic:report', locator: id },
    ...rest,
  };
}
function call(id: string, label: string) {
  return event(id, 'tool-call', { toolCallId: id, payload: { name: 'Write', label } });
}
function result(id: string, owner: string, isError = false) {
  return event(id, 'tool-result', { toolCallId: owner, payload: { isError } });
}
function fixture() {
  const events = [
    event('request', 'user-message', { text: 'Prepare and verify a report' }),
    event('intent-a', 'reasoning', { text: 'I will try cached inputs.' }),
    call('cached', 'try cached inputs'),
    result('cached-error', 'cached', true),
    event('switch', 'assistant-message', { text: 'Abandon cached inputs; use fresh inputs.' }),
    call('edit', 'write temporary report'),
    result('edit-ok', 'edit'),
    call('verify-temporary', 'verify temporary report'),
    result('verify-temporary-ok', 'verify-temporary'),
    call('revert', 'restore original report'),
    result('revert-ok', 'revert'),
    event('pause', 'user-message', { text: 'Pause report; answer a question first.' }),
    event('answer', 'assistant-message', { text: 'Question answered.' }),
    event('resume', 'user-message', { text: 'Resume the report.' }),
    call('fresh', 'write report using fresh inputs'),
    result('fresh-ok', 'fresh'),
    call('verify', 'verify report'),
    result('verify-error', 'verify', true),
    event('claim', 'assistant-message', { text: 'The report is fully verified.' }),
  ];
  const actions = groupActions(events);
  const n = (id: string) => {
    const i = actions.findIndex((a) => a.id === id);
    assert.notEqual(i, -1);
    return i + 1;
  };
  const ev = (id: string) => ({ action: n(id) });
  const labels: WorkingLabels = {
    goals: [
      { id: 'g1', parent: null, name: 'Prepare report', evidence: [ev('request')] },
      {
        id: 'g2',
        parent: 'g1',
        name: 'Try cached inputs',
        status: 'failed',
        evidence: [ev('cached'), ev('switch')],
        incidents: [{ action: n('cached'), text: 'Cached attempt failed' }],
      },
      {
        id: 'g3',
        parent: 'g1',
        name: 'Prepare report with fresh inputs',
        evidence: [ev('edit'), ev('revert'), ev('resume'), ev('fresh')],
      },
      { id: 'g4', parent: null, side: true, name: 'Answer question', evidence: [ev('answer')] },
      {
        id: 'g5',
        parent: 'g1',
        name: 'Verify report',
        status: 'failed',
        evidence: [ev('verify')],
        incidents: [{ action: n('verify'), text: 'Verification failed' }],
      },
    ],
    labels: [
      ['cached', 'g2'],
      ['switch', 'g2'],
      ['edit', 'g3'],
      ['verify-temporary', 'g3'],
      ['revert', 'g3'],
      ['answer', 'g4'],
      ['fresh', 'g3'],
      ['verify', 'g5'],
      ['claim', 'g1'],
    ].map(([id, goal]) => ({ action: n(id!), goal, why: 'Synthetic reference attribution' })),
    order: [],
    uncertain: [
      {
        about: [n('claim'), n('verify')],
        chosen: 'Completion was reported',
        alternative: 'Verification is not established',
        why: 'The verification tool returned an error',
      },
    ],
  };
  const sources = Object.fromEntries(events.map((e) => [e.id, e.source]));
  const converted = labelsToSnapshot(labels, actions, { ...context, sources, last: true });
  return { events, actions, labels, sources, ...converted };
}

test('synthetic trace: preserve abandoned strategy, reverted edit, resumed goal and failed verification', () => {
  const { events, actions, snapshot, warnings } = fixture();
  assert.deepEqual(warnings, []);
  const byId = new Map(actions.map((a) => [a.id, a]));
  assert.deepEqual(byId.get('cached')!.eventIds, ['cached', 'cached-error']);
  assert.match(byId.get('cached')!.description, /\[1 failed\]/);
  assert.deepEqual(byId.get('edit')!.eventIds, ['edit', 'edit-ok']);
  assert.deepEqual(byId.get('verify-temporary')!.eventIds, [
    'verify-temporary',
    'verify-temporary-ok',
  ]);
  assert.doesNotMatch(byId.get('verify-temporary')!.description, /failed/);
  assert.deepEqual(byId.get('revert')!.eventIds, ['revert', 'revert-ok']);
  assert.deepEqual(byId.get('verify')!.eventIds, ['verify', 'verify-error']);
  assert.match(byId.get('verify')!.description, /\[1 failed\]/);
  assert.deepEqual(
    reviewInputs(events, actions, 's').intents.map((i) => i.actionId),
    ['cached'],
  );
  assert.deepEqual(parseGoalSnapshot(snapshot), snapshot);
  assert.deepEqual(checkGoals(snapshot, actions, context), []);
  const goals = new Map(snapshot.goals.map((g) => [g.id, g]));
  assert.equal(goals.get('s/g2')!.status, 'failed');
  assert.equal(goals.get('s/g5')!.status, 'failed');
  assert.equal(goals.get('s/g4')!.track, 'side');
  assert.equal(goals.get('s/g1')!.status, 'unknown');
  assert.deepEqual(
    goals.get('s/g3')!.evidence.map((e) => e.eventId),
    ['edit', 'revert', 'resume', 'fresh'],
  );
  assert.equal(goals.get('s/g5')!.incidents[0]!.actionId, 'verify');
  const assigned = new Map(snapshot.assignments.map((a) => [a.actionId, a.target?.id]));
  assert.equal(assigned.get('edit'), 's/g3');
  assert.equal(assigned.get('fresh'), 's/g3');
  assert.equal(assigned.get('answer'), 's/g4');
  assert.deepEqual(
    snapshot.uncertainties[0]!.subjects.map((s) => s.id),
    ['claim', 'verify'],
  );
  for (const goal of snapshot.goals)
    for (const e of goal.evidence)
      assert.deepEqual(e.source, events.find((event) => event.id === e.eventId)!.source);
});

test('synthetic trace: unknown evidence is flagged and invented quotes are rejected', () => {
  const { actions, snapshot, labels, sources } = fixture();
  const root = snapshot.goals[0]!;
  const invalid = {
    ...snapshot,
    goals: [
      { ...root, evidence: [{ ...root.evidence[0]!, eventId: 'absent' }] },
      ...snapshot.goals.slice(1),
    ],
  };
  assert.ok(checkGoals(invalid, actions, context).some((i) => i.code === 'goal.evidence-event'));
  labels.goals[0] = { ...labels.goals[0], evidence: [{ action: 1, quote: 'verification passed' }] };
  const converted = labelsToSnapshot(labels, actions, { ...context, sources, last: true });
  assert.ok(converted.warnings.length > 0);
  assert.equal(converted.snapshot.goals[0]!.evidence[0]!.quote, undefined);
});

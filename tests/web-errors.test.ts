import assert from 'node:assert/strict';
import { test } from 'node:test';

const { explainError } = await import('../plugins/web/src/app/errors.ts');

test('the web app explains the errors analyses stop with', () => {
  const stale = explainError(
    "The requested module './agents.js' does not provide an export named 'agentIdentity'",
  );
  assert.match(stale.text, /could not load one of its own files/);
  assert.match(stale.hint!, /Restart tracemetis web/);
  assert.equal(stale.cause, 'restart needed');

  // The form earlier versions wrote, without a cause.
  const unfinished = explainError(
    'Presentation did not complete; see presentation/ and use --resume',
  );
  assert.equal(unfinished.text, 'Writing the detail cards and the page did not finish.');
  assert.doesNotMatch(unfinished.hint!, /--resume/);
  assert.equal(unfinished.verbatim, undefined);

  const cards = explainError(
    'TraceMetis: Presentation failed: 2 of 6 detail cards failed, first n6: claude SDK run failed (36020bd9): The SDK omitted valid token usage or exceeded the requested output limit (8000 tokens). Private journal: /home/a/.tracemetis/agents/claude/sessions/4069.jsonl; see /home/a/run/presentation/nodes/report.json and resume the run. See presentation/ and use --resume.',
  );
  assert.equal(
    cards.text,
    "2 of 6 detail cards could not be written. The model's answer ran past its output limit of 8,000 tokens.",
  );
  assert.match(cards.hint!, /^Continue retries only the missing cards/);
  assert.match(cards.hint!, /larger output limit/);
  assert.equal(cards.cause, 'output limit');

  const reasoningLimit = explainError(
    'TraceMetis: Presentation failed: 1 of 1 detail cards failed, first n11: restructure failed (output limit 8000 tokens): pi SDK run failed (196dcd18): The model reached the output token limit before finishing its answer (requested at most 8000 tokens). Private journal: /home/a/.tracemetis/agents/pi/sessions/a396.jsonl; see /home/a/run/presentation/nodes/report.json and resume the run. See presentation/ and use --resume.',
  );
  assert.equal(
    reasoningLimit.text,
    "1 of 1 detail card could not be written. The model's answer ran past its output limit of 8,000 tokens.",
  );
  assert.match(reasoningLimit.hint!, /per-call output limit/);
  assert.equal(reasoningLimit.cause, 'output limit');

  const withheld = explainError(
    'Presentation failed: 1 of 1 detail cards failed, first n1: claude SDK run failed (30f7): The SDK backend failed; inspect the private session journal for its diagnostic. Private journal: /tmp/j.jsonl; see /tmp/report.json and resume the run. See presentation/ and use --resume.',
  );
  assert.match(withheld.text, /^1 of 1 detail card could not be written\. The agent stopped/);
  assert.match(withheld.hint!, /Open Log to find the journal/);

  // A spent budget: the task stopped, and resuming it by hand continues with a fresh budget.
  for (const raw of [
    'Goal analysis failed: Goal analysis model budget exhausted. See goals/ and resume after resolving it.',
    'TraceMetis: Presentation failed: This analysis run used up its presentation token budget (400 model calls). Everything finished so far is kept; resume the analysis to continue with a fresh budget, or raise budget.presentation.maxModelCalls first. See presentation/ and use --resume.',
    'Presentation failed: 3 of 3 detail cards failed, first n1: Presentation model budget exhausted; see /tmp/report.json and resume the run. See presentation/ and use --resume.',
  ]) {
    const budget = explainError(raw);
    assert.match(budget.text, /^This analysis task used up its token budget/, raw);
    assert.match(budget.hint!, /resume the task by hand with Continue/);
    assert.match(budget.hint!, /fresh token budget/);
    assert.equal(budget.cause, 'budget used up');
  }

  assert.match(
    explainError('The analysis stopped with exit code 3; see its log.').text,
    /stopped unexpectedly \(exit code 3\)/,
  );
  const unknown = explainError('Labeler model or instructions changed within a batch');
  assert.equal(unknown.text, 'Labeler model or instructions changed within a batch.');
  assert.equal(unknown.verbatim, true);
});

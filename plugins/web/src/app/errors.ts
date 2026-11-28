/** An error as a reader should see it; the original stays available as details. */
export interface Explained {
  /** What went wrong, in a sentence. */
  readonly text: string;
  /** What to do about it. */
  readonly hint?: string;
  /** A word or two for a status badge. */
  readonly cause?: string;
  /** The text is the original message, since no known cause matched it. */
  readonly verbatim?: true;
}

type Rule = readonly [RegExp, (match: RegExpMatchArray) => Explained];

const tokens = (n: string | undefined) => (n ? ` of ${Number(n).toLocaleString()} tokens` : '');

/** Known causes, most specific first. The first match explains the message. */
const RULES: readonly Rule[] = [
  [
    /does not provide an export named|Cannot find module|ERR_MODULE_NOT_FOUND|dynamically imported module/i,
    () => ({
      text: 'TraceMetis could not load one of its own files; it was probably updated while the service kept running.',
      hint: 'Restart tracemetis web, then start the analysis again.',
      cause: 'restart needed',
    }),
  ],
  [
    /exceeded the requested output (?:limit|token budget)(?: \((\d+) tokens\))?/i,
    (m) => ({
      text: `The model's answer ran past its output limit${tokens(m[1])}.`,
      hint: 'Continue to try again. If it keeps happening, choose a model with a larger output limit for this stage in Settings.',
      cause: 'output limit',
    }),
  ],
  [
    /omitted (?:valid )?token usage/i,
    () => ({
      text: 'The model answered without reporting its token usage, so the answer could not be counted against the budget.',
      hint: 'Continue to try again, or choose another model for this stage in Settings.',
      cause: 'no token usage',
    }),
  ],
  [
    /budget (?:used up|exhausted|exceeded)|(?:used up|exceeded) .*budget/i,
    () => ({
      text: 'This analysis task used up its token budget, so it stopped. Everything finished so far is kept.',
      hint: 'You can resume the task by hand with Continue: the resumed run starts with a fresh token budget and picks up where this one stopped. To let one run do more, raise the budgets in Settings first.',
      cause: 'budget used up',
    }),
  ],
  [
    /rate.?limit|\b429\b|too many requests/i,
    () => ({
      text: 'The model provider is limiting how often it can be called.',
      hint: 'Wait a minute, then Continue.',
      cause: 'rate limited',
    }),
  ],
  [
    /api.?key|unauthori[sz]ed|authenticat|not logged in|\b40[13]\b|forbidden/i,
    () => ({
      text: 'The model provider did not accept the credentials.',
      hint: "Check the provider's API key, or the agent's login, in Settings.",
      cause: 'auth error',
    }),
  ],
  [
    /timed out|timeout/i,
    () => ({
      text: 'A model call took too long and was stopped.',
      hint: 'Continue to try again.',
      cause: 'timed out',
    }),
  ],
  [
    /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|fetch failed|socket hang up/i,
    () => ({
      text: 'The model provider could not be reached.',
      hint: 'Check the provider address in Settings and the network, then Continue.',
      cause: 'unreachable',
    }),
  ],
  [
    /is not compatible with/i,
    () => ({
      text: 'The chosen provider does not work with this agent.',
      hint: 'Choose a provider the agent supports in Settings.',
      cause: 'wrong provider',
    }),
  ],
  [
    /Resume requires the same backend, model and service/i,
    () => ({
      text: 'Continuing needs the agent and model the analysis started with.',
      hint: 'Choose them again, or Re-analyze with the new ones.',
      cause: 'agent changed',
    }),
  ],
  [
    /do not match manifest|input was changed/i,
    () => ({
      text: 'Files this analysis read have changed since it started.',
      hint: 'Re-analyze the session from the beginning.',
      cause: 'inputs changed',
    }),
  ],
  [
    /identities changed|action boundary|match its predecessor|incomplete trailing/i,
    () => ({
      text: 'The session log was rewritten, so it no longer matches the part already analyzed.',
      hint: 'Re-analyze the session from the beginning.',
      cause: 'log changed',
    }),
  ],
  [
    /no extractable actions/i,
    () => ({ text: 'The log has no actions to analyze.', cause: 'no actions' }),
  ],
  [
    /in JSON at position|Unexpected (?:token|end of JSON)|is not valid JSON/i,
    () => ({
      text: 'The log has a line that is not valid JSON; the agent may still have been writing it.',
      hint: 'Rescan once the agent has finished.',
    }),
  ],
  [/ENOENT|no such file/i, () => ({ text: 'The log file no longer exists.' })],
  [
    /EACCES|EPERM|permission denied/i,
    () => ({ text: 'TraceMetis is not allowed to read the log file.' }),
  ],
  [
    /backend failed; inspect the private session journal|diagnostics withheld/i,
    () => ({
      text: 'The agent stopped with an error; its details stay in its private session journal.',
      hint: 'Continue to try again. Open Log to find the journal if it keeps failing.',
      cause: 'agent error',
    }),
  ],
  [
    /stopped with exit code (\d+)/i,
    (m) => ({
      text: `The analysis process stopped unexpectedly (exit code ${m[1]}).`,
      hint: 'Open Log to see its last lines.',
    }),
  ],
];

/** `<Stage> failed: <cause>. <next step>`, and the forms earlier versions wrote. */
const STAGE =
  /^(Goal analysis|Presentation) (?:failed|did not complete)(?:: ([\s\S]*?))?(?:\.|;) (?:See|see) [\s\S]*$/;
/** `N of M detail cards failed, first nX: <cause>`, or the earlier `N detail cards failed`. */
const CARDS = /^(\d+)(?: of (\d+))? detail cards failed(?:, first \w+: ([\s\S]*))?/;

const STAGE_TEXT: Readonly<Record<string, Explained>> = {
  'Goal analysis': {
    text: 'Goal analysis stopped before it finished.',
    hint: 'Open Log to see why; Continue picks up after the last finished batch.',
  },
  Presentation: {
    text: 'Writing the detail cards and the page did not finish.',
    hint: 'Continue picks up where it stopped; the goal tree is kept. Open Log to see why it stopped.',
  },
};

function known(raw: string): Explained | undefined {
  for (const [pattern, explain] of RULES) {
    const match = pattern.exec(raw);
    if (match) return explain(match);
  }
  return undefined;
}

/** The message as the service wrote it, without the command-line prefix. */
export const originalError = (raw: string) => raw.trim().replace(/^TraceMetis: /, '');

/** Explains an error message from the service in words a reader can act on. */
export function explainError(raw: string): Explained {
  const message = originalError(raw);
  const stage = STAGE.exec(message);
  if (stage) {
    const fallback = STAGE_TEXT[stage[1]!]!;
    const cause = stage[2]?.trim();
    if (!cause) return fallback;
    const cards = CARDS.exec(cause);
    if (cards) {
      const [, failed, total, first] = cards;
      const reason = first ? known(first) : undefined;
      if (reason?.cause === 'budget used up') return reason;
      const count = total ? `${failed} of ${total}` : failed;
      const advice = reason?.hint?.replace(/^Continue to try again\.\s*/, '');
      return {
        text: `${count} detail ${failed === '1' ? 'card' : 'cards'} could not be written.${reason ? ' ' + reason.text : ''}`,
        hint: `Continue retries only the missing cards; the goal tree and the finished cards are kept.${advice ? ' ' + advice : ''}`,
        cause: reason?.cause ?? 'detail cards',
      };
    }
    const reason = known(cause);
    // A spent budget says on its own that the task stopped and what to do.
    if (reason?.cause === 'budget used up') return reason;
    return reason
      ? { ...reason, text: `${fallback.text} ${reason.text}` }
      : { ...fallback, text: `${fallback.text} ${sentence(cause)}` };
  }
  return known(message) ?? { text: sentence(message), verbatim: true };
}

/** The message itself, as one sentence of at most 200 characters. */
function sentence(message: string) {
  const text = message.replace(/\s+/g, ' ').trim();
  const clipped = text.length > 200 ? text.slice(0, 199) + '…' : text;
  return /[.!?…]$/.test(clipped) ? clipped : clipped + '.';
}

import { num, t, tp, type MessageKey } from './i18n.js';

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

/** A known cause: its catalog id and the parts of the message its text quotes. */
interface Cause {
  readonly id: CauseId;
  readonly params?: Readonly<Record<string, unknown>>;
}

/** Which texts each cause has besides its sentence: a hint, a badge, and advice for cards. */
const CAUSES = {
  restart: { hint: true, badge: true },
  outputLimit: { hint: true, badge: true, advice: true },
  noUsage: { hint: true, badge: true },
  budget: { hint: true, badge: true },
  rateLimit: { hint: true, badge: true },
  auth: { hint: true, badge: true },
  timeout: { hint: true, badge: true, advice: true },
  unreachable: { hint: true, badge: true },
  wrongProvider: { hint: true, badge: true },
  agentChanged: { hint: true, badge: true },
  inputsChanged: { hint: true, badge: true },
  logChanged: { hint: true, badge: true },
  noActions: { badge: true },
  badJson: { hint: true },
  missingFile: {},
  noAccess: {},
  agentError: { hint: true, badge: true, advice: true },
  exitCode: { hint: true },
} as const satisfies Record<string, CauseParts>;
type CauseId = keyof typeof CAUSES;
interface CauseParts {
  readonly hint?: true;
  readonly badge?: true;
  readonly advice?: true;
}

type Rule = readonly [RegExp, (match: RegExpMatchArray) => Cause];

const tokens = (n: string | undefined) => (n ? t('shell.error.tokens', { n: num(Number(n)) }) : '');

/** Known causes, most specific first. The first match explains the message. */
const RULES: readonly Rule[] = [
  [
    /does not provide an export named|Cannot find module|ERR_MODULE_NOT_FOUND|dynamically imported module/i,
    () => ({ id: 'restart' }),
  ],
  [
    /(?:exceeded the requested output (?:limit|token budget)|reached the output token limit[^(\n]*)(?:\s*\((?:requested at most )?(\d+) tokens\))?/i,
    (m) => ({ id: 'outputLimit', params: { tokens: tokens(m[1]) } }),
  ],
  [/omitted (?:valid )?token usage/i, () => ({ id: 'noUsage' })],
  [
    /budget (?:used up|exhausted|exceeded)|(?:used up|exceeded) .*budget/i,
    () => ({ id: 'budget' }),
  ],
  [/rate.?limit|\b429\b|too many requests/i, () => ({ id: 'rateLimit' })],
  [
    /api.?key|unauthori[sz]ed|authenticat|not logged in|\b40[13]\b|forbidden/i,
    () => ({ id: 'auth' }),
  ],
  [/timed out|timeout/i, () => ({ id: 'timeout' })],
  [
    /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|fetch failed|socket hang up/i,
    () => ({ id: 'unreachable' }),
  ],
  [/is not compatible with/i, () => ({ id: 'wrongProvider' })],
  [/Resume requires the same backend, model and service/i, () => ({ id: 'agentChanged' })],
  [/do not match manifest|input was changed/i, () => ({ id: 'inputsChanged' })],
  [
    /identities changed|action boundary|match its predecessor|incomplete trailing/i,
    () => ({ id: 'logChanged' }),
  ],
  [/no extractable actions/i, () => ({ id: 'noActions' })],
  [
    /in JSON at position|Unexpected (?:token|end of JSON)|is not valid JSON/i,
    () => ({ id: 'badJson' }),
  ],
  [/ENOENT|no such file/i, () => ({ id: 'missingFile' })],
  [/EACCES|EPERM|permission denied/i, () => ({ id: 'noAccess' })],
  [
    /backend failed; inspect the private session journal|diagnostics withheld/i,
    () => ({ id: 'agentError' }),
  ],
  [/stopped with exit code (\d+)/i, (m) => ({ id: 'exitCode', params: { code: m[1] } })],
];

/** The text of one part of a cause; the keys follow `shell.error.<id>.<part>`. */
const part = (cause: Cause, name: 'text' | 'hint' | 'badge' | 'advice') =>
  t(`shell.error.${cause.id}.${name}` as MessageKey, cause.params);

function explain(cause: Cause): Explained {
  const has: CauseParts = CAUSES[cause.id];
  return {
    text: part(cause, 'text'),
    ...(has.hint ? { hint: part(cause, 'hint') } : {}),
    ...(has.badge ? { cause: part(cause, 'badge') } : {}),
  };
}

/** `<Stage> failed: <cause>. <next step>`, and the forms earlier versions wrote. */
const STAGE =
  /^(Goal analysis|Presentation) (?:failed|did not complete)(?:: ([\s\S]*?))?(?:\.|;) (?:See|see) [\s\S]*$/;
/** `N of M detail cards failed, first nX: <cause>`, or the earlier `N detail cards failed`. */
const CARDS = /^(\d+)(?: of (\d+))? detail cards failed(?:, first \w+: ([\s\S]*))?/;

const STAGE_TEXT: Readonly<Record<string, () => Explained>> = {
  'Goal analysis': () => ({
    text: t('shell.error.stageGoals.text'),
    hint: t('shell.error.stageGoals.hint'),
  }),
  Presentation: () => ({
    text: t('shell.error.stagePresentation.text'),
    hint: t('shell.error.stagePresentation.hint'),
  }),
};

function known(raw: string): Cause | undefined {
  for (const [pattern, cause] of RULES) {
    const match = pattern.exec(raw);
    if (match) return cause(match);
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
    const fallback = STAGE_TEXT[stage[1]!]!();
    const cause = stage[2]?.trim();
    if (!cause) return fallback;
    const cards = CARDS.exec(cause);
    if (cards) {
      const [, failed, total, first] = cards;
      const found = first ? known(first) : undefined;
      if (found?.id === 'budget') return explain(found);
      const reason = found && explain(found);
      const has: CauseParts | undefined = found && CAUSES[found.id];
      // Continue already retries, so a cause's advice to try again goes; the rest stays.
      const advice = found && (has?.advice ? part(found, 'advice') : reason?.hint);
      const n = Number(failed);
      return {
        text:
          (total
            ? tp('shell.error.cards.ofOne', 'shell.error.cards.of', n, { failed, total })
            : tp('shell.error.cards.one', 'shell.error.cards.other', n, { failed })) +
          (reason ? ' ' + reason.text : ''),
        hint: t('shell.error.cards.hint') + (advice ? ' ' + advice : ''),
        cause: reason?.cause ?? t('shell.error.cards.badge'),
      };
    }
    const found = known(cause);
    // A spent budget says on its own that the task stopped and what to do.
    if (found?.id === 'budget') return explain(found);
    if (!found) return { ...fallback, text: `${fallback.text} ${sentence(cause)}` };
    const reason = explain(found);
    return { ...reason, text: `${fallback.text} ${reason.text}` };
  }
  const found = known(message);
  return found ? explain(found) : { text: sentence(message), verbatim: true };
}

/** The message itself, as one sentence of at most 200 characters. */
function sentence(message: string) {
  const text = message.replace(/\s+/g, ' ').trim();
  const clipped = text.length > 200 ? text.slice(0, 199) + '…' : text;
  return /[.!?…]$/.test(clipped) ? clipped : clipped + '.';
}

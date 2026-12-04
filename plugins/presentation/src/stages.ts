import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  GoalSnapshot,
  ModelProvider,
  Presentation,
  SessionStageContext,
  SessionStage,
} from '@tracemetis/core';
import { BudgetExhausted, checkGoals, languageOf, languageRule } from '@tracemetis/core';
import { PLUGIN_API_VERSION, type PluginDefinition } from '@tracemetis/plugin-sdk';
import { makeContext, type Inputs } from './context.js';
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  MAX_OUTPUT_TOKENS,
  MIN_OUTPUT_TOKENS,
  digest,
  job,
  load,
  save,
  usage,
} from './journal.js';
import { t, type MessageLanguage } from './locales.gen.js';
import { makePack } from './pack.js';
import { record, string, display } from './validation.js';

export interface Config {
  model?: string | undefined;
  directory: string;
  concurrency: number;
  maxOutputTokens: number;
  retryOutputTokens: number;
  /**
   * Fresh attempts for a detail card after a failed one; a card still failing is skipped and
   * its node keeps its display text. The stage fails when every card fails, or when the run's
   * budget is used up.
   */
  retries: number;
  /**
   * Nodes whose detail card the details stage writes, by ID with or without the
   * `<sessionId>/` prefix; every node when absent. The others keep the card an earlier run
   * wrote while they are unchanged, else their display text.
   */
  targets?: readonly string[] | undefined;
}

export { DEFAULT_MAX_OUTPUT_TOKENS, MIN_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS };

/** Whether `targets` asks for the detail card of a node of `snapshot`; every node without them. */
export function wantsDetail(
  snapshot: Pick<GoalSnapshot, 'sessionId'>,
  targets: readonly string[] | undefined,
): (id: string) => boolean {
  if (!targets) return () => true;
  const prefix = snapshot.sessionId + '/';
  const ids = new Set(targets);
  return (id) => ids.has(id) || (id.startsWith(prefix) && ids.has(id.slice(prefix.length)));
}

export function parseConfig(value: unknown): Config {
  const o = record(value),
    model = o.model === undefined ? undefined : string(o.model),
    directory = string(o.directory);
  if (
    o.targets !== undefined &&
    (!Array.isArray(o.targets) || o.targets.some((t) => typeof t !== 'string' || !t))
  )
    throw new Error('targets must be a list of node IDs');
  const targets = o.targets as string[] | undefined;
  const concurrency = o.concurrency ?? 2,
    maxOutputTokens = o.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    retryOutputTokens = o.retryOutputTokens ?? maxOutputTokens,
    retries = o.retries ?? 1;
  if (!Number.isSafeInteger(retries) || Number(retries) < 0 || Number(retries) > 5)
    throw new Error('retries must be 0–5');
  if (!Number.isSafeInteger(concurrency) || Number(concurrency) < 1 || Number(concurrency) > 8)
    throw new Error('Concurrency must be 1–8');
  if (
    !Number.isSafeInteger(maxOutputTokens) ||
    Number(maxOutputTokens) < MIN_OUTPUT_TOKENS ||
    Number(maxOutputTokens) > MAX_OUTPUT_TOKENS
  )
    throw new Error(`maxOutputTokens must be ${MIN_OUTPUT_TOKENS}–${MAX_OUTPUT_TOKENS}`);
  if (
    !Number.isSafeInteger(retryOutputTokens) ||
    Number(retryOutputTokens) < Number(maxOutputTokens) ||
    Number(retryOutputTokens) > MAX_OUTPUT_TOKENS
  )
    throw new Error(`retryOutputTokens must be between maxOutputTokens and ${MAX_OUTPUT_TOKENS}`);
  return {
    model,
    directory,
    concurrency: Number(concurrency),
    maxOutputTokens: Number(maxOutputTokens),
    retryOutputTokens: Number(retryOutputTokens),
    retries: Number(retries),
    ...(targets ? { targets: [...new Set(targets)] } : {}),
  };
}
const reads = [
  'analysis.snapshot',
  'trace.actions',
  'trace.events',
  'presentation.materials',
] as const;
const systemFor = (locale: string) =>
  t('stages.system', {}, languageOf(locale)) + languageRule(locale);
/** A prompt file with the final newline the catalog leaves out. */
const prompt = (
  name: 'display' | 'questions' | 'card' | 'restructure',
  language: MessageLanguage,
) => t(`prompts/${name}`, {}, language) + '\n';
function context(inputs: Inputs, run: SessionStageContext) {
  const s = inputs['analysis.snapshot'];
  if (s.runId !== run.runId || s.sessionId !== run.sessionId || s.revision !== run.revision)
    throw new Error('Presentation context must match snapshot identity and revision');
  const errors = checkGoals(s, inputs['trace.actions'], run).filter((i) => i.severity === 'error');
  if (errors.length)
    throw new Error('Invalid goal snapshot: ' + errors.map((e) => e.message).join('; '));
  if (
    inputs['trace.actions'].some((a) => a.sessionId !== s.sessionId) ||
    inputs['trace.events'].some((e) => e.sessionId !== s.sessionId)
  )
    throw new Error('Presentation inputs must belong to one session');
  return makeContext(inputs);
}
export async function generateDisplay(
  config: Config,
  model: ModelProvider,
  inputs: Inputs,
  run: SessionStageContext,
): Promise<Presentation> {
  const ctx = context(inputs, run),
    rules = prompt('display', languageOf(run.locale)),
    used = usage();
  const identity = {
    rules,
    nodes: ctx.nodes,
    actions: ctx.actionRows,
    materials: ctx.materials,
    locale: run.locale,
    version: '1',
  };
  // Cache the model's wire document and validate it again when resuming.
  const result = await job({
    directory: config.directory,
    identity,
    model: config.model,
    system: systemFor(run.locale),
    maxOutputTokens: config.maxOutputTokens,
    retryOutputTokens: config.retryOutputTokens,
    provider: model,
    context: run,
    usage: used,
    parse: (value) => {
      display(value, ctx, run.locale);
      return value;
    },
    run: async (conversation) => {
      const language = languageOf(run.locale);
      return conversation.ask(
        'display',
        rules +
          '\n\n' +
          t('stages.displayFormat', {}, language) +
          t('stages.displayLimits', {}, language) +
          t('stages.inputData', {}, language) +
          JSON.stringify(identity),
        (value) => {
          display(value, ctx, run.locale);
          return value;
        },
      );
    },
  });
  await save(join(config.directory, 'usage.json'), used);
  return display(result, ctx, run.locale);
}

/** The detail prompts in the reader's language. */
const detailPrompts = (locale: string) =>
  (['questions', 'card', 'restructure'] as const).map((name) => prompt(name, languageOf(locale)));

const followUps = (language: MessageLanguage) => ({
  empty: t('stages.followUpEmpty', {}, language),
  card: t('stages.followUpCard', {}, language),
});

/** The card body between the first `<card>` and `</card>`, without a Markdown fence around it. */
function cardBody(text: string): string | undefined {
  const inner = /<card>([\s\S]*?)<\/card>/u.exec(text)?.[1]?.trim();
  const fenced = inner && /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/u.exec(inner)?.[1];
  return (fenced ?? inner)?.trim() || undefined;
}

interface DetailCard {
  /** The model's replies to the three turns, as written. */
  questions: string;
  card: string;
  restructured: string;
  /** The reader-facing card: the text between the tags of the third reply. */
  markdown: string;
}

function detail(value: unknown): DetailCard {
  const o = record(value),
    restructured = string(o.restructured),
    markdown = cardBody(restructured);
  if (!markdown || markdown !== o.markdown) throw new Error('Saved card differs from its reply');
  return { questions: string(o.questions), card: string(o.card), restructured, markdown };
}

const cardSections = (d: DetailCard) => [
  { blocks: [{ kind: 'markdown' as const, text: d.markdown }] },
];

/** The card accepted for a node, while `key`, its material and name, matches the one it was written for. */
async function savedCard(
  directory: string,
  alias: string,
  key: () => string,
): Promise<DetailCard | undefined> {
  const saved = (await load(join(directory, alias, 'accepted.json')).catch(() => undefined)) as
    { result?: unknown; resultHash?: string; key?: string } | undefined;
  if (!saved?.result || saved.resultHash !== digest(saved.result)) return undefined;
  // A card written for an earlier tree waits for its replacement.
  if (saved.key !== key()) return undefined;
  try {
    return detail(saved.result);
  } catch {
    return undefined;
  }
}

/**
 * Reads the detail cards accepted so far without calling a model, for showing an unfinished
 * details stage. Nodes without an accepted card keep their display text; `done` lists the
 * targets whose card is included.
 */
export async function acceptedDetails(
  directory: string,
  inputs: Inputs & { 'presentation.display': Presentation },
): Promise<{ presentation: Presentation; done: string[] }> {
  const ctx = makeContext(inputs),
    base = inputs['presentation.display'];
  const material = makePack({
    snapshot: inputs['analysis.snapshot'],
    actions: inputs['trace.actions'],
    events: inputs['trace.events'],
    display: base,
    files: inputs['presentation.files'],
    locale: base.locale,
  });
  const done: string[] = [];
  const nodes = await Promise.all(
    base.nodes.map(async (node) => {
      const id = node.target.id,
        alias = ctx.aliases.get(id);
      if (!alias) return node;
      const card = await savedCard(directory, alias, () =>
        digest({ pack: material.pack(id), name: material.name(id) }),
      );
      if (!card) return node;
      done.push(id);
      return { ...node, sections: cardSections(card) };
    }),
  );
  return { presentation: { ...base, nodes }, done };
}

type CardError = { id: string; target: string; attempts: number; message: string };

export async function generateDetails(
  config: Config,
  model: ModelProvider,
  inputs: Inputs & { 'presentation.display': Presentation },
  run: SessionStageContext,
  onProgress: (text: string) => void = () => {},
): Promise<Presentation> {
  const ctx = context(inputs, run),
    base = inputs['presentation.display'];
  if (
    base.runId !== run.runId ||
    base.sessionId !== run.sessionId ||
    base.snapshotRevision !== run.revision ||
    base.nodes.length !== ctx.entities.length ||
    new Set(base.nodes.map((n) => n.target.id)).size !== ctx.entities.length ||
    base.nodes.some((n) => !ctx.aliases.has(n.target.id))
  )
    throw new Error('Display input must cover this snapshot exactly');
  const rules = detailPrompts(run.locale),
    asks = followUps(languageOf(run.locale)),
    used = usage();
  const material = makePack({
    snapshot: ctx.snapshot,
    actions: inputs['trace.actions'],
    events: inputs['trace.events'],
    display: base,
    files: inputs['presentation.files'],
    locale: run.locale,
  });
  const wanted = wantsDetail(ctx.snapshot, config.targets);
  const chosen = ctx.entities.filter((e) => wanted(e.id));
  const result = new Map<string, Presentation['nodes'][number]>(),
    errors: CardError[] = [];
  await mkdir(config.directory, { recursive: true });
  const nodeOf = (id: string) => base.nodes.find((n) => n.target.id === id)!;
  await Promise.all(
    ctx.entities
      .filter((e) => !wanted(e.id))
      .map(async (entity) => {
        const card = await savedCard(config.directory, ctx.aliases.get(entity.id)!, () =>
          digest({ pack: material.pack(entity.id), name: material.name(entity.id) }),
        );
        if (card) result.set(entity.id, { ...nodeOf(entity.id), sections: cardSections(card) });
      }),
  );
  // Readers take the cards this file lists as skipped: those that failed in this run, and
  // those that failed before and were not asked for again.
  const before = (await load(join(config.directory, 'report.json')).catch(() => undefined)) as
    { errors?: Partial<CardError>[] } | undefined;
  const carried = (before?.errors ?? []).flatMap((e) =>
    typeof e.target === 'string' &&
    ctx.aliases.has(e.target) &&
    !wanted(e.target) &&
    !result.has(e.target)
      ? [{ ...(e as CardError), id: ctx.aliases.get(e.target)! }]
      : [],
  );
  let next = 0,
    completed = 0,
    written = Promise.resolve(),
    spent: BudgetExhausted | undefined;
  const report = () =>
    run.onProgress?.({ done: completed, total: chosen.length, failed: errors.length });
  const record = () => {
    const value = {
      completed,
      total: chosen.length,
      usage: { ...used },
      errors: [...carried, ...errors],
    };
    written = written.then(() => save(join(config.directory, 'report.json'), value));
    return written;
  };
  await record();
  report();
  const nonempty = (text: string) => {
    if (!text.trim()) throw new Error(asks.empty);
    return text;
  };
  async function worker() {
    while (next < chosen.length && !spent) {
      run.signal.throwIfAborted();
      const entity = chosen[next++]!,
        alias = ctx.aliases.get(entity.id)!,
        node = nodeOf(entity.id),
        pack = material.pack(entity.id),
        name = material.name(entity.id);
      const write = () =>
        job({
          directory: join(config.directory, alias),
          identity: { pack, name, rules, locale: run.locale, version: '2' },
          key: digest({ pack, name }),
          model: config.model,
          maxOutputTokens: config.maxOutputTokens,
          retryOutputTokens: config.retryOutputTokens,
          provider: model,
          context: run,
          usage: used,
          parse: detail,
          run: async (conversation) => {
            const fill = (text: string, view: string) =>
              text.trimEnd().replace('{{VIEW}}', view).replaceAll('{{NODE}}', name);
            const questions = await conversation.say(
              'questions',
              fill(rules[0]!, pack + '\n---\n'),
              nonempty,
            );
            await conversation.text('questions.md', questions);
            const draft = await conversation.say('card', rules[1]!.trimEnd(), nonempty);
            await conversation.text('card.md', draft);
            let markdown = '';
            const restructured = await conversation.say(
              'restructure',
              rules[2]!.trimEnd(),
              (text) => {
                markdown = cardBody(text) ?? '';
                if (!markdown) throw new Error(asks.card);
                return text;
              },
            );
            await conversation.text('restructured.md', restructured);
            return { questions, card: draft, restructured, markdown };
          },
        });
      const tries = config.retries + 1;
      for (let attempt = 1; ; attempt++) {
        try {
          const card = await write();
          result.set(entity.id, { ...node, sections: cardSections(card) });
          onProgress(`${++completed}/${chosen.length} ${alias} ${node.title}`);
          report();
          break;
        } catch (error) {
          if (run.signal.aborted) throw error;
          // A spent budget fails every later card the same way: the run stops, and the cards
          // not written yet wait for a resume, which starts with a fresh budget.
          if (error instanceof BudgetExhausted) {
            spent ??= error;
            break;
          }
          const message = error instanceof Error ? error.message : 'Generation failed';
          if (attempt < tries) {
            onProgress(`${alias} failed (attempt ${attempt} of ${tries}), retrying: ${message}`);
            continue;
          }
          errors.push({ id: alias, target: entity.id, attempts: attempt, message });
          await record();
          onProgress(`${alias} skipped after ${attempt} failed attempts: ${message}`);
          report();
          break;
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(config.concurrency, chosen.length) }, worker));
  await record();
  if (spent) throw spent;
  if (errors.length && errors.length === chosen.length)
    throw new Error(
      `${errors.length} of ${chosen.length} detail cards failed, first ${errors[0]!.id}: ${errors[0]!.message}; see ${config.directory}/report.json and resume the run`,
    );
  return { ...base, nodes: base.nodes.map((n) => result.get(n.target.id) ?? n) };
}

function definition(
  kind: 'display' | 'details',
): PluginDefinition<'stage', Config, { readonly model: 'model' }> {
  const id = 'tracemetis.presentation-' + kind;
  return {
    manifest: {
      id,
      kind: 'stage',
      version: '0.1.0-dev.0',
      apiVersion: PLUGIN_API_VERSION,
      description:
        kind === 'display'
          ? 'Short display titles and conclusions.'
          : 'Three-turn reader questions, card and Markdown layout from per-node material.',
      dependencies: { model: 'model' },
    },
    parseConfig,
    async create(config, { model }, lifetime) {
      lifetime.signal.throwIfAborted();
      const options = parseConfig(config),
        disposed = new AbortController();
      const runContext = (run: SessionStageContext) => ({
        ...run,
        signal: AbortSignal.any([lifetime.signal, run.signal, disposed.signal]),
      });
      const service =
        kind === 'display'
          ? ({
              id,
              version: '1',
              execution: 'model',
              scope: 'session',
              reads,
              writes: 'presentation.display',
              run: ({ inputs }: { inputs: Inputs }, run: SessionStageContext) =>
                generateDisplay(options, model, inputs, runContext(run)),
            } satisfies SessionStage<(typeof reads)[number], 'presentation.display'>)
          : ({
              id,
              version: '1',
              execution: 'model',
              scope: 'session',
              reads: [...reads, 'presentation.display'],
              writes: 'analysis.presentation',
              run: (
                { inputs }: { inputs: Inputs & { 'presentation.display': Presentation } },
                run: SessionStageContext,
              ) =>
                generateDetails(options, model, inputs, runContext(run), (message) =>
                  lifetime.logger.info(message),
                ),
            } satisfies SessionStage<
              (typeof reads)[number] | 'presentation.display',
              'analysis.presentation'
            >);
      return {
        service,
        async dispose() {
          disposed.abort();
        },
      };
    },
  };
}
export const displayPlugin = definition('display');
export const detailsPlugin = definition('details');
export type DisplayStage = SessionStage<(typeof reads)[number], 'presentation.display'>;
export type DetailsStage = SessionStage<
  (typeof reads)[number] | 'presentation.display',
  'analysis.presentation'
>;

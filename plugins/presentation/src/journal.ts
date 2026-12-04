import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BudgetExhausted,
  checkBudget,
  languageOf,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RunContext,
  type SessionStageContext,
} from '@tracemetis/core';
import { t } from './locales.gen.js';

export const DEFAULT_MAX_OUTPUT_TOKENS = 8000;
export const MIN_OUTPUT_TOKENS = 100;
export const MAX_OUTPUT_TOKENS = 32000;

export const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
export async function save(path: string, value: unknown): Promise<void> {
  const temp = path + '.' + randomUUID() + '.tmp';
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n');
  await rename(temp, path);
}
export async function load(path: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}
export interface Usage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
}
export const usage = (): Usage => ({ calls: 0, inputTokens: 0, outputTokens: 0 });

function document(content: string): unknown {
  const clean = content.trim(),
    fence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/u.exec(clean);
  return JSON.parse(fence?.[1] ?? clean) as unknown;
}
export interface ConversationJob {
  ask<T>(phase: string, prompt: string, parse: (value: unknown) => T): Promise<T>;
  /**
   * A turn answered in free text. `check` throws an error whose message is sent as the
   * follow-up request in the same conversation.
   */
  say<T>(phase: string, prompt: string, check: (text: string) => T): Promise<T>;
  save(name: string, value: unknown): Promise<void>;
  text(name: string, value: string): Promise<void>;
}

/** Moves the records of a job whose inputs have changed aside, kept for audit. */
async function supersede(directory: string): Promise<void> {
  const names = await readdir(directory);
  const target = join(directory, 'superseded');
  await mkdir(target, { recursive: true });
  const earlier = (await readdir(target)).filter((n) => /^\d+$/.test(n)).length;
  const into = join(target, String(earlier + 1).padStart(3, '0'));
  await mkdir(into);
  for (const name of names)
    if (name !== 'superseded') await rename(join(directory, name), join(into, name));
}

/** Accepted jobs are reusable; interrupted attempts are retained and restarted in a fresh conversation. */
export async function job<T>(options: {
  directory: string;
  identity: unknown;
  /** Saved with the result, so readers can tell whether it is still current. */
  key?: string;
  model?: string | undefined;
  /** Absent for jobs whose prompts carry their own framing. */
  system?: string | undefined;
  maxOutputTokens: number;
  /** Explicitly increased cap for fresh attempts after an interruption or failure. */
  retryOutputTokens?: number;
  provider: ModelProvider;
  context: RunContext;
  usage: Usage;
  parse: (value: unknown) => T;
  run: (conversation: ConversationJob) => Promise<T>;
}): Promise<T> {
  const { directory, context, provider } = options;
  context.signal.throwIfAborted();
  if (!provider.openConversation)
    throw new Error(
      'Presentation stages require a provider with isolated conversations (use AnyAgent)',
    );
  await mkdir(directory, { recursive: true });
  const baseInput = {
    input: options.identity,
    model: options.model,
    system: options.system,
  };
  const hash = digest(baseInput);
  const legacyHashes = new Set([
    digest({ ...baseInput, outputLimit: DEFAULT_MAX_OUTPUT_TOKENS }),
    digest({ ...baseInput, outputLimit: options.maxOutputTokens }),
  ]);
  const existing = (await load(join(directory, 'accepted.json'))) as
    { inputHash: string; result: unknown; resultHash: string } | undefined;
  if (existing) {
    if (existing.resultHash !== digest(existing.result))
      throw new Error('Saved presentation job differs from its result hash: ' + directory);
    if (existing.inputHash === hash || legacyHashes.has(existing.inputHash))
      return options.parse(existing.result);
    await supersede(directory);
  }
  const attempts = (await readdir(directory)).filter((n) => /^attempt-\d+$/.test(n)).sort();
  const attempt = join(directory, 'attempt-' + String(attempts.length + 1).padStart(3, '0'));
  await mkdir(attempt);
  await save(join(attempt, 'input.json'), { inputHash: hash, input: options.identity });
  const conversation = await provider.openConversation(context);
  const history: ModelRequest['messages'][number][] = options.system
    ? [{ role: 'system', content: options.system }]
    : [];
  let sequence = 0;
  const locale = (context as Partial<SessionStageContext>).locale ?? 'en';
  const language = languageOf(locale);
  const turn = async <T>(
    phase: string,
    prompt: string,
    parse: (content: string) => T,
    text: boolean,
  ): Promise<T> => {
    history.push({ role: 'user', content: prompt });
    for (let repair = 0; ; repair++) {
      context.signal.throwIfAborted();
      checkBudget('presentation', context.budget, options.usage);
      options.usage.calls++;
      const prefix = join(attempt, String(++sequence).padStart(2, '0') + '-' + phase);
      const request: ModelRequest = {
        model: options.model,
        messages: [...history],
        maxOutputTokens: Math.min(
          attempts.length
            ? (options.retryOutputTokens ?? options.maxOutputTokens)
            : options.maxOutputTokens,
          context.budget.maxOutputTokens - options.usage.outputTokens,
        ),
      };
      await save(prefix + '.request.json', request);
      let response: ModelResponse;
      try {
        response = await conversation.generate(request, context);
      } catch (error) {
        await save(prefix + '.failure.json', {
          status: 'failed',
          name: error instanceof Error ? error.name : 'Error',
          phase,
          maxOutputTokens: request.maxOutputTokens,
        });
        if (context.signal.aborted || error instanceof BudgetExhausted) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `${phase} failed (output limit ${request.maxOutputTokens} tokens): ${message}`,
          { cause: error },
        );
      }
      await save(prefix + '.response.json', response);
      if (
        ![response.inputTokens, response.outputTokens].every(
          (n) => Number.isSafeInteger(n) && n! >= 0,
        )
      )
        throw new Error('Model omitted token usage');
      options.usage.inputTokens += response.inputTokens!;
      options.usage.outputTokens += response.outputTokens!;
      checkBudget('presentation', context.budget, options.usage, true);
      history.push({ role: 'assistant', content: response.content });
      try {
        const result = parse(response.content);
        await save(prefix + '.check.json', { passed: true, repair });
        if (!text) await save(join(attempt, phase + '.json'), result);
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await save(prefix + '.check.json', { passed: false, repair, issues: [message] });
        if (repair >= context.budget.maxRepairRounds)
          throw new Error(phase + ' validation failed: ' + message, { cause: error });
        history.push({
          role: 'user',
          content: text ? message : t('journal.repair', {}, language) + message,
        });
      }
    }
  };
  const ask: ConversationJob['ask'] = (phase, prompt, parse) =>
    turn(phase, prompt, (content) => parse(document(content)), false);
  const say: ConversationJob['say'] = (phase, prompt, check) => turn(phase, prompt, check, true);
  try {
    const result = options.parse(
      await options.run({
        ask,
        say,
        save: (name, value) => save(join(attempt, name), value),
        text: (name, value) => writeFile(join(attempt, name), value),
      }),
    );
    await save(join(directory, 'accepted.json'), {
      inputHash: hash,
      ...(options.key !== undefined ? { key: options.key } : {}),
      resultHash: digest(result),
      attempt: attempts.length + 1,
      result,
    });
    return result;
  } finally {
    await conversation.close();
  }
}

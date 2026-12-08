import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { dirname, basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { GoalRun, writeJson, writeText, type GoalProgress, type GoalRunView } from './goal-run.js';
import { parseArgs } from 'node:util';
import {
  isLanguage,
  languageRule,
  localeOf,
  type Language,
  type SessionStageContext,
} from '@tracemetis/runtime';
import { AnyAgentModelProvider } from '@tracemetis/model-anyagent';
import { reportModelCall } from './health.js';
import { CliModelProvider } from '@tracemetis/model-cli';
import { budgetOf, readConfig, type UserConfig } from './config.js';
import { resolveAgents, serviceBindings, type AgentChoice, type ResolvedAgents } from './agents.js';
import { readStandards, goalStandards } from './standards.js';
import { goalReport, incrementalReport } from './goal-report.js';
import { savedJson, recoveredCalls, callSummary, type CallSummary } from './goal-recovery.js';
import { isDeepStrictEqual } from 'node:util';
import type { CliOutput } from './index.js';
import { acquireLock, releaseLock } from './lock.js';
import { FORMAT_USAGE, isFormat } from './trajectory.js';
import { t } from './locales.gen.js';

type Role = 'labeler' | 'namer' | 'reorganizer';
const STAGE_ROLE = { label: 'labeler', organize: 'reorganizer', name: 'namer' } as const;
/** A model call that takes longer fails and is retried in a fresh conversation. */
const CALL_TIMEOUT_MS = 240_000;
/** Already labeled actions shown before each batch. */
const CONTEXT = 6;

function serviceHash(bindings: unknown) {
  return createHash('sha256').update(JSON.stringify(bindings)).digest('hex');
}

/** Flags shared by the analysis commands; values left unset fall back to the saved settings. */
export const agentFlags = {
  agent: { type: 'string' },
  provider: { type: 'string' },
  model: { type: 'string' },
  effort: { type: 'string' },
  ...stageFlags('label'),
  ...stageFlags('organize'),
  ...stageFlags('name'),
} as const;

/** `--<stage>-agent`, `-provider`, `-model` and `-effort`. */
export function stageFlags<S extends string>(stage: S) {
  const flag = { type: 'string' } as const;
  return {
    [`${stage}-agent`]: flag,
    [`${stage}-provider`]: flag,
    [`${stage}-model`]: flag,
    [`${stage}-effort`]: flag,
  } as Record<`${S}-${'agent' | 'provider' | 'model' | 'effort'}`, typeof flag>;
}

/** One stage's flags, or the defaults' with an empty prefix. */
export function agentOverride(flags: Readonly<Record<string, unknown>>, prefix = '') {
  const get = (name: string) => {
    const value = flags[prefix + name];
    return typeof value === 'string' ? value : undefined;
  };
  return {
    client: get('agent'),
    provider: get('provider'),
    model: get('model'),
    effort: get('effort'),
  };
}

export function agentOverrides(flags: Readonly<Record<string, unknown>>) {
  return {
    default: agentOverride(flags),
    label: agentOverride(flags, 'label-'),
    organize: agentOverride(flags, 'organize-'),
    name: agentOverride(flags, 'name-'),
  };
}

export async function runGoalAnalysis(
  args: readonly string[],
  output: CliOutput,
  host: {
    signal?: AbortSignal;
    configuration?: UserConfig;
    agents?: ResolvedAgents;
    /** Extends the input file and reports whether it grew: before each --watch poll, and with --finish to read on. */
    refreshInput?: () => Promise<boolean>;
  } = {},
): Promise<number> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const signal = host.signal
    ? AbortSignal.any([host.signal, controller.signal])
    : controller.signal;
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let lock: string | undefined;
  const agentProviders: AnyAgentModelProvider[] = [];
  try {
    const parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        resume: { type: 'boolean' },
        finish: { type: 'boolean' },
        watch: { type: 'boolean' },
        'poll-ms': { type: 'string', default: '1000' },
        material: { type: 'string', multiple: true },
        out: { type: 'string' },
        'run-dir': { type: 'string' },
        'standards-dir': { type: 'string' },
        'state-dir': { type: 'string' },
        ...agentFlags,
        engine: { type: 'string' },
        rounds: { type: 'string', default: '3' },
        'no-names': { type: 'boolean' },
        'no-reorg': { type: 'boolean' },
        'compact-window': { type: 'string', default: '36' },
        'batch-min': { type: 'string', default: '22' },
        'batch-max': { type: 'string', default: '34' },
        language: { type: 'string' },
      },
    });
    const [format, input] = parsed.positionals;
    const flags = parsed.values;
    const config = host.configuration ?? (await readConfig());
    const engine = flags.engine ?? 'anyagent';
    if (engine !== 'cli' && engine !== 'anyagent')
      throw new Error('engine must be anyagent or cli');
    const { stages, services } =
      host.agents ?? resolveAgents(config, agentOverrides(flags), engine);
    const rounds = Number(flags.rounds);
    const pollMs = Number(flags['poll-ms']);
    const compactWindow = Number(flags['compact-window']);
    const reorg = !flags['no-reorg'];
    const batch = { min: Number(flags['batch-min']), max: Number(flags['batch-max']) };
    if (
      parsed.positionals.length !== 2 ||
      !input ||
      !flags.out ||
      (flags.resume && !flags['run-dir']) ||
      (flags.watch && flags.finish) ||
      !Number.isSafeInteger(pollMs) ||
      pollMs < 1 ||
      !isFormat(format) ||
      !Number.isSafeInteger(rounds) ||
      rounds < 1 ||
      rounds > 10 ||
      !Number.isSafeInteger(compactWindow) ||
      compactWindow < 0 ||
      !Number.isSafeInteger(batch.min) ||
      !Number.isSafeInteger(batch.max) ||
      batch.min < 1 ||
      batch.max < batch.min ||
      (flags.language !== undefined && !isLanguage(flags.language))
    ) {
      output.stderr(
        `Usage: tracemetis analyze-goals <${FORMAT_USAGE}> <trace.jsonl> --out <session.goals.json> [--standards-dir <repo>] [--engine cli|anyagent] [--agent claude|codex|pi|cursor|codebuddy|antigravity] [--provider <name>] [--model <model>] [--effort low|medium|high] [--<label|organize|name>-{agent,provider,model,effort} <value>] [--watch | --finish] [--language en|zh] [--material <reference.md>] [--rounds 3] [--no-names] [--no-reorg] [--compact-window 36] [--batch-min 22] [--batch-max 34] [--run-dir <directory>] [--state-dir <directory>] [--resume]\n`,
      );
      return 2;
    }
    const out = resolve(flags.out);
    const stamp = new Date().toISOString().replaceAll(':', '-');
    const runDirectory = resolve(flags['run-dir'] ?? join(dirname(out), 'goal-runs', stamp));
    // Refuse to overwrite a prior run: raw calls and rounds are the audit trail.
    await mkdir(dirname(runDirectory), { recursive: true });
    if (!flags.resume) await mkdir(runDirectory);
    const lockPath = join(runDirectory, '.running');
    if (!(await acquireLock(lockPath, { started: stamp })))
      throw new Error(
        'Goal run is locked: ' + lockPath + '. Another process is running it; stop that one first.',
      );
    lock = lockPath;
    const inputPath = resolve(input);
    const materials: Record<string, string> = Object.create(null);
    for (const path of flags.material ?? []) {
      const name = basename(path);
      if (Object.hasOwn(materials, name))
        throw new Error('Duplicate reference document name ' + name);
      materials[name] = await readFile(path, 'utf8');
    }
    // A resumed run keeps its language.
    const savedLanguage = flags.resume
      ? (
          (await savedJson(join(runDirectory, 'manifest.json'))) as
            { language?: Language } | undefined
        )?.language
      : undefined;
    const language: Language =
      (flags.language as Language | undefined) ??
      savedLanguage ??
      config.language ??
      config.uiLanguage ??
      'en';
    const locale = localeOf(language);
    const standards = goalStandards(
      await readStandards(flags['standards-dir'], language),
      materials,
      language,
    );
    const { names, definition, ops } = standards;
    const system = standards.system + languageRule(locale);
    const naming = !flags['no-names'];
    // Each budget applies to one caller: the user-turn and labeler calls of a batch, or its naming.
    const context: SessionStageContext = {
      runId: 'goals/' + stamp,
      sessionId: '',
      revision: 1,
      locale,
      signal,
      budget: { ...budgetOf(config, 'goals'), maxRepairRounds: rounds - 1 },
    };
    const calls: CallSummary[] = [];
    let sequence = 0;
    let callDirectory = runDirectory;
    const prefixes = new WeakMap<object, string>();
    const reported: Partial<Record<Role, string>> = {};
    const provider = (choice: AgentChoice, role: Role) => {
      const { client } = choice;
      if (engine === 'anyagent') {
        const agent = new AnyAgentModelProvider({
          client,
          role,
          services,
          ...(flags['state-dir'] ? { stateDirectory: resolve(flags['state-dir']) } : {}),
          ...(choice.service ? { service: choice.service } : {}),
          ...(choice.effort ? { effort: choice.effort } : {}),
          async onStart(request, prompt) {
            const prefix = join(callDirectory, String(++sequence).padStart(2, '0') + '-' + role);
            prefixes.set(request, prefix);
            await writeFile(
              prefix + '.request.json',
              JSON.stringify({ ...request, sdkPrompt: prompt }, null, 2) + '\n',
            );
          },
          async onResult(call, content, request) {
            reportModelCall({
              client: call.client,
              provider: choice.provider,
              status: call.status,
              failure: call.failure?.code,
            });
            const prefix = prefixes.get(request)!;
            await writeFile(prefix + '.agent.json', JSON.stringify(call, null, 2) + '\n');
            if (call.status !== 'completed') return;
            const { inputTokens, outputTokens, reportedModel } = call;
            const model = reportedModel ?? request.model;
            if (model) reported[role] = model;
            const response = { model, inputTokens, outputTokens, content };
            const summary: CallSummary = {
              ...call,
              engine: 'anyagent',
              reportedModel: model,
              response: {
                model,
                ...(inputTokens !== undefined ? { inputTokens } : {}),
                ...(outputTokens !== undefined ? { outputTokens } : {}),
              },
            };
            calls.push(summary);
            await writeFile(prefix + '.usage.json', JSON.stringify(summary, null, 2) + '\n');
            await writeFile(prefix + '.response.json', JSON.stringify(response, null, 2) + '\n');
            output.stderr(
              `${role} ${model ?? '(backend default; model not reported)'} ${call.sessionId} input=${inputTokens} output=${outputTokens}\n`,
            );
          },
        });
        agentProviders.push(agent);
        return agent;
      }
      return new CliModelProvider({
        client: client as 'claude' | 'codex',
        ...(choice.effort ? { effort: choice.effort } : {}),
        async onRawOutput(raw, request) {
          const prefix = join(callDirectory, `${String(++sequence).padStart(2, '0')}-${role}`);
          prefixes.set(request, prefix);
          await writeFile(prefix + '.request.json', JSON.stringify(request, null, 2) + '\n');
          await writeFile(prefix + '.raw.jsonl', raw);
        },
        async onCall(call, request) {
          const summary = callSummary(call);
          calls.push(summary);
          if (call.reportedModel) reported[role] = call.reportedModel;
          const prefix = prefixes.get(request)!;
          await writeFile(prefix + '.usage.json', JSON.stringify(summary, null, 2) + '\n');
          await writeFile(prefix + '.response.json', JSON.stringify(call.response, null, 2) + '\n');
          output.stderr(
            `${role}: ${call.reportedModel}, ${Math.round(call.elapsedMs / 1000)}s, input=${call.response.inputTokens}, output=${call.response.outputTokens}\n`,
          );
        },
      });
    };
    const digest = (text: string) => createHash('sha256').update(text).digest('hex');
    const used = {
      label: stages.label,
      organize: reorg ? stages.organize : null,
      name: naming ? stages.name : null,
    };
    const manifest = {
      version: 6,
      agentConfiguration: 'user-v2',
      workflow: 'ops',
      batching: { ...batch, context: CONTEXT },
      compactWindow,
      reorg,
      format,
      inputPath,
      engine,
      agents: used,
      serviceHash: serviceHash(
        serviceBindings(
          Object.fromEntries(
            Object.values(used).flatMap((c) =>
              c?.service ? [[c.service, services[c.service]!]] : [],
            ),
          ),
        ),
      ),
      rounds,
      naming,
      materials: Object.fromEntries(
        Object.entries(materials).map(([name, content]) => [name, digest(content)]),
      ),
      systemHash: digest(system),
      namesHash: digest(names),
      language,
    };
    if (flags.resume) {
      const saved = (await savedJson(join(runDirectory, 'manifest.json'))) as
        typeof manifest | undefined;
      if (saved && !saved.language)
        throw new Error(
          'Goal runs made before runs recorded their language cannot be resumed; start this one again in a new run directory',
        );
      if (saved && saved.version !== manifest.version)
        throw new Error(
          `Goal runs made before manifest version ${manifest.version} cannot be resumed; start this one again in a new run directory`,
        );
      if (!saved || !isDeepStrictEqual(saved, manifest))
        throw new Error('Resumed source, materials, standards or models do not match manifest');
      for (const name of await readdir(runDirectory))
        if (name.startsWith('batch-'))
          calls.push(...(await recoveredCalls(join(runDirectory, name), stages.label.client)));
    } else {
      await writeJson(join(runDirectory, 'manifest.json'), manifest);
      await writeFile(join(runDirectory, 'system.md'), system);
      await writeFile(join(runDirectory, 'NAMES.md'), names);
    }
    const stem = out.endsWith('.json') ? out.slice(0, -5) : out;
    const base = basename(out).replace(/\.goals\.json$/, '');
    await mkdir(dirname(out), { recursive: true });
    let publishedBatch = '';
    let publishedStatus = '';
    let current: GoalProgress | undefined;
    async function publish(view: GoalRunView) {
      const last = view.batches.at(-1);
      if (current && (last?.record.to ?? 0) >= current.to && last?.record.from === current.from)
        current = undefined;
      const status = {
        output: last ? out : null,
        runDirectory,
        finished: view.checkpoint.finished,
        revision: last?.result.snapshot.revision ?? 0,
        accepted: last?.result.accepted ?? null,
        observedActions: Math.max(view.observedActions, view.readActions),
        actions: last?.input.actions.length ?? 0,
        bufferedActions: view.bufferedActions,
        batches: view.batches.length,
        goals: last?.result.snapshot.goals.length ?? 0,
        rounds: last?.result.rounds.length ?? 0,
        ...(current
          ? { current: { stage: current.stage, from: current.from, to: current.to } }
          : {}),
        agents: Object.fromEntries(
          Object.entries(used).flatMap(([stage, choice]) => {
            const model = reported[STAGE_ROLE[stage as keyof typeof STAGE_ROLE]];
            return choice
              ? [[stage, { ...choice, ...(model ? { reportedModel: model } : {}) }]]
              : [];
          }),
        ),
      };
      const ranges = view.batches.map((b) => b.record);
      if (last && publishedBatch !== last.record.directory + ':' + view.checkpoint.finished) {
        const {
          result,
          input: { actions },
        } = last;
        const inputHash = last.input.inputHash ?? '';
        await writeJson(out, result.snapshot);
        await writeJson(stem + '.display.json', last.display);
        await writeJson(stem + '.labels.json', result.state.labels);
        await writeJson(stem + '.check.json', {
          accepted: result.accepted,
          finished: view.checkpoint.finished,
          batches: view.batches.map((b) => ({
            ...b.record,
            accepted: b.result.accepted,
            rounds: b.result.rounds.length,
            issues: b.result.issues,
            warnings: b.result.warnings,
          })),
          provenance: { runDirectory, inputHash, labeler: stages.label.model ?? null },
          rounds: result.rounds,
          calls,
        });
        await writeFile(
          stem + '.md',
          goalReport(
            result.snapshot,
            actions,
            result,
            last.display,
            {
              runDirectory,
              inputHash,
              labeler: stages.label.model ?? t('analyze.labeler.1', {}, language),
              engine: engine === 'anyagent' ? 'anyagent' : 'cli',
            },
            language,
          ) +
            incrementalReport(
              ranges,
              view.batches.map((b) => b.result),
              runDirectory,
              dirname(out),
              language,
            ),
        );
        const lines = actions.map((a) => JSON.stringify(a)).join('\n') + '\n';
        await writeText(join(dirname(out), base + '.actions.jsonl'), lines);
        await writeText(join(runDirectory, 'actions.jsonl'), lines);
        await writeText(
          join(dirname(out), base + '.events.jsonl'),
          last.input.events.map((e) => JSON.stringify(e)).join('\n') + '\n',
        );
        publishedBatch = last.record.directory + ':' + view.checkpoint.finished;
      }
      if (JSON.stringify(status) !== publishedStatus) {
        await writeJson(join(runDirectory, 'batches.json'), ranges);
        await writeJson(stem + '.state.json', {
          ...status,
          progress: last?.result.state.progress ?? {},
        });
        output.stdout(JSON.stringify(status) + '\n');
        publishedStatus = JSON.stringify(status);
      }
    }
    const range = (p: GoalProgress) => `actions ${p.from}–${p.to} of ${p.total}`;
    async function progress(p: GoalProgress) {
      const done = p.from - 1;
      output.stderr(
        p.stage === 'label'
          ? `Batch ${p.batch}: grouping ${range(p)} into goals (${done} analyzed).\n`
          : p.stage === 'organize'
            ? `Batch ${p.batch}: organized goal ${p.goal}.\n`
            : `Batch ${p.batch}: naming goals for ${range(p)}.\n`,
      );
      current = p;
      await publish(run.view);
    }
    const run = await GoalRun.open({
      directory: runDirectory,
      input: inputPath,
      format,
      context,
      onUpdate: async (view) => {
        await publish(view);
        const last = view.batches.at(-1);
        if (last && !current)
          output.stderr(
            `Batch ${view.batches.length} done: ${last.record.to} of ${Math.max(view.observedActions, view.readActions)} actions analyzed, ${last.result.snapshot.goals.length} goals` +
              (last.result.issues.length
                ? `, ${last.result.issues.length} issues left (${last.record.directory}/check.json).\n`
                : '.\n'),
          );
      },
      onProgress: progress,
      batch,
      models(directory, actions, events) {
        callDirectory = directory;
        sequence = 0;
        output.stderr(`Records: ${directory}\n`);
        const byId = new Map(events.map((e) => [e.id, e]));
        const sources = Object.fromEntries(
          actions.map((a) => [a.id, byId.get(a.eventIds[0]!)!.source]),
        );
        return {
          labeler: {
            provider: provider(stages.label, 'labeler'),
            model: stages.label.model,
            system,
            maxOutputTokens: 64_000,
            actionSources: sources,
            fixRounds: rounds - 1,
            attempts: 4,
            timeoutMs: CALL_TIMEOUT_MS,
            effort: 'high',
            context: CONTEXT,
            compactWindow,
          },
          ...(naming
            ? {
                namer: {
                  provider: provider(stages.name, 'namer'),
                  model: stages.name.model,
                  spec: names,
                  maxOutputTokens: 16_000,
                  attempts: 4,
                  timeoutMs: CALL_TIMEOUT_MS,
                },
              }
            : {}),
          ...(reorg
            ? {
                reorganizer: {
                  provider: provider(stages.organize, 'reorganizer'),
                  model: stages.organize.model,
                  maxOutputTokens: 64_000,
                  effort: 'high' as const,
                  definition,
                  ops,
                  attempts: 4,
                  timeoutMs: CALL_TIMEOUT_MS,
                },
              }
            : {}),
          async close() {
            await Promise.all(agentProviders.splice(0).map((p) => p.close()));
          },
        };
      },
    });
    do {
      // A one-shot run of a complete log finishes it.
      await run.update(flags.finish ?? !flags.watch);
      if (flags.watch) {
        await delay(pollMs, undefined, { signal });
        await host.refreshInput?.();
      }
    } while (flags.watch || (flags.finish && (await host.refreshInput?.())));
    return 0;
  } catch (error) {
    if (signal.aborted) return 130;
    output.stderr('TraceMetis: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    try {
      await Promise.all(agentProviders.map((p) => p.close()));
    } finally {
      if (lock) await releaseLock(lock, output);
    }
  }
}

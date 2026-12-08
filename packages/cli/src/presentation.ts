import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  PluginRegistry,
  defaultPresentation,
  parseActions,
  parseEvents,
  parseGoalSnapshot,
  parsePresentation,
  validateSessionView,
  isLanguage,
  localeOf,
  type Language,
  type SessionStageContext,
  type StageProgress,
} from '@tracemetis/runtime';
import { AnyAgentModelProvider, type Services } from '@tracemetis/model-anyagent';
import { reportModelCall } from './health.js';
import { acquireLock, releaseLock } from './lock.js';
import {
  displayPlugin,
  detailsPlugin,
  presentationFromNames,
  type Inputs,
  type DisplayStage,
  type DetailsStage,
  type NamedDisplay,
} from '@tracemetis/presentation';
import { documentFacts } from '@tracemetis/trajectory';
import { renderExport } from '@tracemetis/web';
import { writeJson, writeText } from './goal-run.js';
import { budgetOf, concurrencyOf, readConfig, type UserConfig } from './config.js';
import { resolveAgents, type AgentChoice } from './agents.js';
import type { CliOutput } from './index.js';

const usage =
  'Usage: tracemetis generate-presentation <session.goals.json> --actions <actions.jsonl> --out <presentation.json> --run-dir <directory> [--html <session.html>] [--events <events.jsonl>] [--display <display.json>] [--material <file>] [--source-dir <directory>] [--agent claude|codex|pi|cursor|codebuddy|antigravity] [--provider <name>] [--model <model>] [--effort low|medium|high] [--concurrency 2] [--language en|zh] [--details <goal or constraint ID>]... [--no-details] [--state-dir <directory>] [--resume] [--call-output-tokens <limit>] [--retry-output-tokens <limit>]\n\nEvery node gets a detail card unless --details names the ones that do; --no-details writes none. Cards written by an earlier run stay while their node is unchanged. --concurrency cards are written at once: the saved "concurrency.details" setting by default, else 2. --source-dir is the working directory of the agent, which shortens the file paths in the detail material.\n';

export function presentationOutputLimits(
  config: UserConfig,
  flags: { callOutputTokens?: string | undefined; retryOutputTokens?: string | undefined },
): { maxOutputTokens: number; retryOutputTokens: number } {
  const budget = budgetOf(config, 'presentation');
  const maxOutputTokens =
    flags.callOutputTokens !== undefined
      ? Number(flags.callOutputTokens)
      : budget.maxCallOutputTokens;
  const retryOutputTokens =
    flags.retryOutputTokens !== undefined
      ? Number(flags.retryOutputTokens)
      : Math.max(budget.retryOutputTokens, maxOutputTokens);
  return { maxOutputTokens, retryOutputTokens };
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function jsonl(path: string): Promise<unknown[]> {
  return (await readFile(path, 'utf8'))
    .split('\n')
    .filter((s) => s.trim())
    .map((s) => JSON.parse(s) as unknown);
}
export async function runPresentation(
  args: readonly string[],
  output: CliOutput,
  host: {
    signal?: AbortSignal;
    configuration?: UserConfig;
    agent?: { readonly choice: AgentChoice; readonly services: Services };
    /** Detail cards finished so far, after each card. */
    onProgress?: (progress: StageProgress) => void;
  } = {},
): Promise<number> {
  const controller = new AbortController(),
    stop = () => controller.abort();
  const signal = host.signal
    ? AbortSignal.any([host.signal, controller.signal])
    : controller.signal;
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let lock: string | undefined, provider: AnyAgentModelProvider | undefined;
  const disposers: (() => Promise<void>)[] = [];
  try {
    const parsed = parseArgs({
        args: [...args],
        allowPositionals: true,
        options: {
          actions: { type: 'string' },
          events: { type: 'string' },
          display: { type: 'string' },
          out: { type: 'string' },
          html: { type: 'string' },
          'run-dir': { type: 'string' },
          'state-dir': { type: 'string' },
          material: { type: 'string', multiple: true },
          'source-dir': { type: 'string' },
          agent: { type: 'string' },
          provider: { type: 'string' },
          model: { type: 'string' },
          effort: { type: 'string' },
          concurrency: { type: 'string' },
          'call-output-tokens': { type: 'string' },
          'retry-output-tokens': { type: 'string' },
          resume: { type: 'boolean' },
          language: { type: 'string' },
          details: { type: 'string', multiple: true },
          'no-details': { type: 'boolean' },
          help: { type: 'boolean', short: 'h' },
        },
      }),
      v = parsed.values,
      [file] = parsed.positionals;
    if (v.help) {
      output.stdout(usage);
      return 0;
    }
    if (
      parsed.positionals.length !== 1 ||
      !file ||
      !v.actions ||
      !v.out ||
      v.html === '' ||
      !v['run-dir'] ||
      (v.language !== undefined && !isLanguage(v.language)) ||
      v.details?.some((id) => !id.trim()) ||
      (v['no-details'] && v.details)
    ) {
      output.stderr(usage);
      return 2;
    }
    signal.throwIfAborted();
    const config = host.configuration ?? (await readConfig());
    let agent = host.agent;
    if (!agent) {
      const resolved = resolveAgents(config, {
        present: { client: v.agent, provider: v.provider, model: v.model, effort: v.effort },
      });
      agent = { choice: resolved.stages.present, services: resolved.services };
    }
    const { services } = agent;
    const { client, model, service, effort } = agent.choice;
    const directory = resolve(v['run-dir']),
      out = resolve(v.out),
      html = v.html === undefined ? undefined : resolve(v.html);
    const sources = [file, v.actions, v.events, v.display, ...(v.material ?? [])]
      .filter((p): p is string => !!p)
      .map((p) => resolve(p));
    if (out === html || sources.some((p) => p === out || p === html))
      throw new Error('Outputs must be distinct and must not overwrite inputs');
    const snapshot = parseGoalSnapshot(JSON.parse(await readFile(file, 'utf8')) as unknown),
      actions = parseActions(await jsonl(v.actions)),
      events = v.events ? parseEvents(await jsonl(v.events)) : [];
    const named = v.display
      ? (JSON.parse(await readFile(v.display, 'utf8')) as NamedDisplay)
      : undefined;
    if (named && (typeof named.goals !== 'object' || typeof named.constraints !== 'object'))
      throw new Error('Invalid display.json');
    const materials: Record<string, string> = Object.create(null);
    for (const path of v.material ?? []) {
      const name = basename(path);
      if (Object.hasOwn(materials, name)) throw new Error('Duplicate material ' + name);
      materials[name] = await readFile(path, 'utf8');
    }
    const limits = presentationOutputLimits(config, {
      callOutputTokens: v['call-output-tokens'],
      retryOutputTokens: v['retry-output-tokens'],
    });
    const options = displayPlugin.parseConfig({
      model,
      directory: join(directory, 'display'),
      concurrency: Number(v.concurrency ?? concurrencyOf(config).details),
      maxOutputTokens: limits.maxOutputTokens,
      retryOutputTokens: limits.retryOutputTokens,
    });
    // Validate the entire source before making paid calls or reserving an audit directory.
    validateSessionView({
      sessionId: snapshot.sessionId,
      snapshot,
      actions,
      events,
      presentation: defaultPresentation(snapshot),
    });
    await mkdir(dirname(directory), { recursive: true });
    if (!v.resume) await mkdir(directory);
    const lockPath = join(directory, '.running');
    if (!(await acquireLock(lockPath, { started: new Date().toISOString() })))
      throw new Error(
        'Presentation run is locked: ' +
          lockPath +
          '. Another process is running it; stop that one first.',
      );
    lock = lockPath;
    const manifestPath = join(directory, 'manifest.json');
    // A resumed run keeps its language.
    const saved = v.resume
      ? (JSON.parse(await readFile(manifestPath, 'utf8')) as { language?: Language })
      : undefined;
    if (saved && !saved.language)
      throw new Error(
        'Presentations made before runs recorded their language cannot be resumed; start this one again in a new directory',
      );
    const language: Language =
      (v.language as Language | undefined) ??
      saved?.language ??
      config.language ??
      config.uiLanguage ??
      'en';
    const inputs: Inputs = {
      'analysis.snapshot': snapshot,
      'trace.actions': actions,
      'trace.events': events,
      'presentation.materials': materials,
      ...(events.length
        ? { 'presentation.files': documentFacts(events, actions, v['source-dir'], language) }
        : {}),
    };
    const binding = service ? services[service]! : undefined;
    const manifest = {
      version: 1,
      agentConfiguration: 'user-v1',
      engine: 'anyagent',
      client,
      model,
      service: service ?? null,
      effort: effort ?? null,
      bindingHash: hash(
        binding
          ? { baseURL: binding.baseURL, model: binding.model, type: binding.type }
          : { native: true },
      ),
      inputHash: hash(inputs),
      displayHash: named ? hash(named) : null,
      sourcePaths: sources,
      stages: named
        ? [detailsPlugin.manifest.id]
        : [displayPlugin.manifest.id, detailsPlugin.manifest.id],
      language,
    };
    // A tree that grew since keeps the cards whose inputs did not change; only the settings
    // must match.
    const settings = (value: typeof manifest) => {
      const rest: Record<string, unknown> = { ...value };
      delete rest.inputHash;
      delete rest.displayHash;
      return hash(rest);
    };
    if (saved && settings(saved as typeof manifest) !== settings(manifest))
      throw new Error('Resume models, service binding or sources differ from saved manifest');
    await writeJson(manifestPath, manifest);
    await mkdir(join(directory, 'agent-calls'), { recursive: true });
    provider = new AnyAgentModelProvider({
      client,
      role: 'labeler',
      services,
      ...(service ? { service } : {}),
      ...(effort ? { effort } : {}),
      ...(v['state-dir'] ? { stateDirectory: resolve(v['state-dir']) } : {}),
      onResult: async (call) => {
        reportModelCall({
          client: call.client,
          provider: agent.choice.provider,
          status: call.status,
          failure: call.failure?.code,
        });
        await writeJson(join(directory, 'agent-calls', call.runId + '.json'), call);
        output.stderr(
          `${call.client} ${call.reportedModel ?? call.requestedModel ?? '(backend default; model not reported)'} ${call.status} ${Math.round(call.elapsedMs / 1000)}s input=${call.inputTokens ?? 0} output=${call.outputTokens ?? 0}\n`,
        );
      },
    });
    const lifetime = {
      signal,
      logger: {
        debug() {},
        info: (s: string) => output.stderr(s + '\n'),
        warn: (s: string) => output.stderr(s + '\n'),
        error: (s: string) => output.stderr(s + '\n'),
      },
    };
    const presentationBudget = budgetOf(config, 'presentation');
    const context: SessionStageContext = {
      runId: snapshot.runId,
      sessionId: snapshot.sessionId,
      revision: snapshot.revision,
      locale: localeOf(language),
      signal,
      ...(host.onProgress ? { onProgress: host.onProgress } : {}),
      budget: {
        maxModelCalls: presentationBudget.maxModelCalls,
        maxInputTokens: presentationBudget.maxInputTokens,
        maxOutputTokens: presentationBudget.maxOutputTokens,
        maxRepairRounds: presentationBudget.maxRepairRounds,
      },
    };
    const registry = new PluginRegistry('stage');
    let display;
    if (named) display = presentationFromNames(snapshot, named, context.locale);
    else {
      const displayInstance = await displayPlugin.create(options, { model: provider }, lifetime);
      disposers.push(() => displayInstance.dispose());
      registry.register(displayPlugin.manifest, displayInstance.service);
      output.stderr(
        `Generating display for ${snapshot.goals.length + snapshot.constraints.length} nodes with ${client}/${model ?? '(user default)'}\n`,
      );
      display = await (registry.resolve(displayPlugin.manifest.id) as DisplayStage).run(
        { inputs },
        context,
      );
    }
    await writeJson(join(directory, 'display.presentation.json'), display);
    const targets = v['no-details'] ? [] : v.details;
    const detailsInstance = await detailsPlugin.create(
      { ...options, directory: join(directory, 'nodes'), ...(targets ? { targets } : {}) },
      { model: provider },
      lifetime,
    );
    disposers.push(() => detailsInstance.dispose());
    registry.register(detailsPlugin.manifest, detailsInstance.service);
    const presentation = await (registry.resolve(detailsPlugin.manifest.id) as DetailsStage).run(
      { inputs: { ...inputs, 'presentation.display': display } },
      context,
    );
    parsePresentation(presentation, snapshot);
    const view = { sessionId: snapshot.sessionId, snapshot, actions, events, presentation };
    validateSessionView(view);
    await mkdir(dirname(out), { recursive: true });
    signal.throwIfAborted();
    await writeJson(out, presentation);
    if (html) {
      await mkdir(dirname(html), { recursive: true });
      await writeText(
        html,
        await renderExport({ sessions: [view] }, config.theme ? { theme: config.theme } : {}),
      );
    }
    // Sum durable responses, including interrupted/repair attempts, so resume cannot hide costs.
    const responses: {
      inputTokens: number;
      outputTokens: number;
      conversationId?: string;
      model: string;
    }[] = [];
    let failedRequests = 0;
    async function collect(dir: string): Promise<void> {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await collect(path);
        else if (entry.name.endsWith('.response.json'))
          responses.push(JSON.parse(await readFile(path, 'utf8')) as (typeof responses)[number]);
        else if (entry.name.endsWith('.failure.json')) failedRequests++;
      }
    }
    await collect(directory);
    const report = {
      completed: true,
      presentation: out,
      html: html ?? null,
      nodes: presentation.nodes.length,
      cards: presentation.nodes.filter((n) => n.sections.length).length,
      actions: actions.length,
      detailRounds: 3,
      calls: responses.length + failedRequests,
      completedResponses: responses.length,
      failedRequests,
      tokenUsageComplete: failedRequests === 0,
      conversations: new Set(responses.map((r) => r.conversationId)).size,
      models: [...new Set(responses.map((r) => r.model))],
      inputTokens: responses.reduce((n, r) => n + r.inputTokens, 0),
      outputTokens: responses.reduce((n, r) => n + r.outputTokens, 0),
      checks: ['node coverage', 'title widths', 'nonempty replies', 'card tags'],
      factReview:
        'Detail cards are checked for format only; no fact review or evidence check was run.',
    };
    await writeJson(join(directory, 'report.json'), report);
    output.stdout(JSON.stringify(report) + '\n');
    return 0;
  } catch (error) {
    if (signal.aborted) return 130;
    output.stderr('TraceMetis: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  } finally {
    controller.abort();
    await Promise.allSettled(disposers.map((dispose) => dispose()));
    try {
      await provider?.close();
    } finally {
      if (lock) await releaseLock(lock, output);
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }
  }
}

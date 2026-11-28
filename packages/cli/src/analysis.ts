import { createHash } from 'node:crypto';
import { access, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  parseActions,
  parseEvents,
  parseGoalSnapshot,
  parsePresentation,
  isLanguage,
  type Language,
  type StageProgress,
} from '@tracemetis/runtime';
import { parseConfig as presentationConfig } from '@tracemetis/presentation';
import { cursorIncidental, originFile } from '@tracemetis/trajectory';
import type { AgentFormat } from '@tracemetis/web';
import { concurrencyOf, readConfig, type UserConfig } from './config.js';
import {
  agentFlags,
  agentOverride,
  agentOverrides,
  runGoalAnalysis,
  stageFlags,
} from './analyze.js';
import { agentIdentity, resolveAgents, serviceBindings } from './agents.js';
import { runPresentation } from './presentation.js';
import { readStandards } from './standards.js';
import { readBinding, runServiceAnalysis } from './service-client.js';
import { writeJson, writeText } from './goal-run.js';
import { goalReadOffset, sourceDirectory, writeAnalysisPage } from './analysis-files.js';
import type { CliOutput } from './index.js';
import { FORMAT_USAGE, isFormat } from './trajectory.js';

const usage = `Usage: tracemetis analyze <${FORMAT_USAGE}> <trace.jsonl> --out <directory>
  [--agent claude|codex|pi|cursor|codebuddy|antigravity] [--provider <name>] [--model <model>]
  [--effort low|medium|high]
  [--<stage>-agent <agent>] [--<stage>-provider <name>] [--<stage>-model <model>]
  [--<stage>-effort <effort>]   with <stage> label, organize, name or present
  [--material <file>] [--standards-dir <directory>] [--rounds 3]
  [--no-reorg] [--compact-window 36] [--batch-min 22] [--batch-max 34]
  [--concurrency 2] [--state-dir <directory>] [--resume] [--retry-output-tokens <limit>]
  [--watch [--poll-ms 1000] | --finish] [--language en|zh] [--no-serve] [--port <port>]
  [--no-details] [--details all|<goal or constraint ID>]... [--resume --details-only]
  [--service [--profile <name>] | --no-service]

Analyze one completed log through AnyAgent. Each batch of 22–34 actions is labeled with one ops
call, checked by the program and fixed in the same conversation; the labeler sees recent
branches in full and quiet ones folded (--compact-window 0 shows the whole tree). Quiet subtrees
with structural problems are consolidated in one call (--no-reorg turns this off), and box names
and conclusions are written after each batch. The output directory contains session.html (tree
and timeline replay), actions/events, the goal tree, presentation, input snapshots and all
stage records.

The log is copied first and analyzed as it was. --watch instead follows a log that is still
being written and adds batches as it grows; Ctrl+C stops watching and keeps the progress.
Run --resume --finish once the agent has ended to complete the tree and its detail cards.

While it runs, the tree is shown in the browser: a running "tracemetis web" lists it, or a
temporary viewer starts and prints its address. --no-serve turns this off.
Each stage (label: group actions into goals, organize, name, present: detail cards) runs on
the agent, provider, model and thinking effort chosen for it with the --<stage>_ flags, else
the flags without a stage, else the stage's saved setting, else the saved default (see
"tracemetis config"). A provider and its model are chosen together: a model given without a
provider runs on the agent's own login. A provider is one saved in the settings.
Use --resume with the same input and model settings to continue an interrupted run.
--language sets the language of names, conclusions and detail cards: the saved "language"
setting by default, else English. A resumed analysis keeps the language it started with.

The tree has names and conclusions only; detail cards are written for the blocks asked for.
--details asks for them, also when resuming: the ID of a goal or constraint (g3, c1), or all
for every block now and in later batches, which the saved "details" setting all asks for when
an analysis starts (--no-details overrides it). A resumed analysis keeps the cards it asked for
and writes again those whose block has changed. --resume --details-only writes only the cards
this invocation asks for (all of them without --details), without reading the log or
analyzing new actions. Cards do not depend on each other: --concurrency of them are written
at once, the saved "concurrency.details" setting by default, else 2.
`;
const serviceUsage = `
--service runs the analysis on the analysis service in the settings ("tracemetis config
service.url"): the log is uploaded, the service analyzes it with the agents of its profile
(--profile, else service.profile, else the service's default) and the output directory receives
its files as they are written. The saved "service.default" setting makes it the default;
--no-service analyzes here. Agent, model and tuning flags do not apply there, nor --watch. A
resume of such an analysis continues it on the service.
`;

export interface AnalysisStart {
  readonly directory: string;
  readonly format: AgentFormat;
  readonly source: string;
  readonly mode: 'complete' | 'live';
  readonly serve: boolean;
  readonly port?: number;
}

export interface AnalysisHost {
  readonly signal?: AbortSignal;
  readonly configuration?: UserConfig;
  /**
   * Called once the run holds its directory; the command line registers the analysis and
   * shows it in the browser. The returned function runs when the analysis ends.
   */
  readonly announce?: (start: AnalysisStart) => Promise<(() => Promise<void>) | undefined>;
  /** The saved "service.default" setting may send the analysis to the analysis service. */
  readonly serviceDefault?: boolean;
}

/** Flags that choose how this computer analyzes; the service's profile decides them there. */
const LOCAL_FLAGS = [
  ...Object.keys({ ...agentFlags, ...stageFlags('present') }),
  'material',
  'standards-dir',
  'rounds',
  'no-reorg',
  'compact-window',
  'batch-min',
  'batch-max',
  'concurrency',
  'state-dir',
  'retry-output-tokens',
  'watch',
  'finish',
  'poll-ms',
].map((name) => '--' + name);
/** The blocks an analysis writes detail cards for: every one, or these goal and constraint IDs. */
type DetailTargets = 'all' | readonly string[];

const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const identity = (value: unknown) => digest(JSON.stringify(value));
async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
const SNAPSHOT = 'inputs/session.jsonl';
function complete(line: Uint8Array): boolean {
  try {
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
    return true;
  } catch {
    return false;
  }
}
const splitLines = (bytes: Buffer): Buffer[] => {
  const lines: Buffer[] = [];
  for (let from = 0; from < bytes.length;) {
    const lf = bytes.indexOf(0x0a, from);
    const to = lf < 0 ? bytes.length : lf;
    lines.push(bytes.subarray(from, to));
    from = to + 1;
  }
  return lines;
};

/**
 * How far the original holds the copy's lines in order, apart from lines repeated back to
 * back and records the format calls incidental, which may be dropped or moved: the first
 * `matched` lines of the copy are there, and the original goes on from its line `from`.
 * `matched` is short of the copy's length when a line the copy holds changed or went away.
 */
function continuation(
  kept: readonly Buffer[],
  now: readonly Buffer[],
  incidental: (line: string) => boolean,
): { matched: number; from: number } {
  const minor = (line: Buffer) => incidental(line.toString('utf8'));
  let j = 0;
  for (const [i, line] of kept.entries()) {
    if (j < now.length && now[j]!.equals(line)) j++;
    else if (i > 0 && kept[i - 1]!.equals(line)) continue;
    else if (minor(line)) continue;
    else {
      let k = j;
      while (k < now.length && !now[k]!.equals(line) && minor(now[k]!)) k++;
      if (k === now.length || !now[k]!.equals(line)) return { matched: i, from: j };
      j = k + 1;
    }
  }
  return { matched: kept.length, from: j };
}

/**
 * Brings the analysis's copy of a log up to the original. The copy is only ever changed in
 * place: the goal reader's cursor records the file's identity and a hash of what it read.
 * An original rewritten without changing what the copy holds, as Cursor does, contributes
 * only its lines past the copy's last one. When it changed lines the copy holds, as Cursor
 * does when a checkpoint is restored, the copy follows it from the first changed line only if
 * that line starts at or past `rebaseAfter`, the bytes nothing may change. Returns whether the
 * copy changed.
 */
export async function syncSnapshot(
  original: string,
  copy: string,
  incidental: (line: string) => boolean = () => false,
  rebaseAfter?: number,
): Promise<boolean> {
  const kept = await readFile(copy).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  const source = await open(original, 'r');
  try {
    const size = (await source.stat()).size,
      have = kept?.length ?? 0;
    const bytes = Buffer.alloc(size);
    for (let at = 0; at < size;) {
      const { bytesRead } = await source.read(bytes, at, size - at, at);
      if (!bytesRead) break;
      at += bytesRead;
    }
    // A last line still being written waits for the next sync.
    let end = bytes.lastIndexOf(0x0a) + 1;
    if (end < size && complete(bytes.subarray(end))) end = size;
    let added: Buffer;
    // Where the copy is cut before `added` is written; undefined appends.
    let cut: number | undefined;
    if (!kept || (size >= have && bytes.subarray(0, have).equals(kept)))
      added = bytes.subarray(have, Math.max(end, have));
    else {
      const lines = splitLines(kept);
      const now = splitLines(bytes.subarray(0, end));
      const { matched, from } = continuation(lines, now, incidental);
      if (matched < lines.length) {
        cut = lines.slice(0, matched).reduce((at, line) => at + line.length + 1, 0);
        if (rebaseAfter === undefined || cut < rebaseAfter)
          throw new Error(
            'The log was changed, not only extended, since this analysis copied it; start a new analysis of it',
          );
      }
      const rest = now.slice(from);
      added = rest.length
        ? Buffer.concat([
            Buffer.from(cut !== undefined || kept.at(-1) === 0x0a ? '' : '\n'),
            ...rest.flatMap((line) => [line, Buffer.from('\n')]),
          ])
        : Buffer.alloc(0);
    }
    // Cursor logs take their session and workspace from where they are kept.
    const origin = originFile(copy);
    if (!(await exists(origin))) {
      await mkdir(dirname(copy), { recursive: true });
      await writeJson(origin, { source: original });
    }
    if (!added.length && kept && cut === undefined) return false;
    await mkdir(dirname(copy), { recursive: true });
    const target = await open(copy, cut === undefined ? 'a' : 'r+', 0o600);
    try {
      if (cut === undefined) await target.writeFile(added);
      else {
        await target.truncate(cut);
        await target.write(added, 0, added.length, cut);
      }
      await target.sync();
    } finally {
      await target.close();
    }
    return added.length > 0 || cut !== undefined;
  } finally {
    await source.close();
  }
}
async function lines(path: string): Promise<unknown[]> {
  return (await readFile(path, 'utf8'))
    .split('\n')
    .filter((s) => s.trim())
    .map((s) => JSON.parse(s) as unknown);
}

/** A stage's output, passed on; the last failure it reports becomes the cause in the run's error. */
function stageOutput(output: CliOutput, label: string) {
  let failure: string | undefined;
  return {
    stderr: (s: string) => {
      output.stderr(s);
      for (const line of s.split('\n'))
        if (line.startsWith('TraceMetis: ')) failure = line.slice('TraceMetis: '.length).trim();
    },
    stdout: (s: string) => output.stderr(label + s),
    failed: (stage: string, next: string) =>
      new Error(`${stage} failed${failure ? `: ${failure}` : ''}. ${next}`),
  };
}
/** Offline composition root. Each existing stage owns its own durable recovery records. */
export async function runAnalysis(
  args: readonly string[],
  output: CliOutput,
  host: AnalysisHost = {},
): Promise<number> {
  const controller = new AbortController(),
    stop = () => controller.abort();
  const signal = host.signal
    ? AbortSignal.any([host.signal, controller.signal])
    : controller.signal;
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let lock: string | undefined,
    directory: string | undefined,
    phase = 'inputs',
    exitCode = 1,
    verified = false,
    live = false,
    watching = false,
    close: (() => Promise<void>) | undefined;
  try {
    const parsed = parseArgs({
        args: [...args],
        allowPositionals: true,
        options: {
          out: { type: 'string' },
          resume: { type: 'boolean' },
          help: { type: 'boolean', short: 'h' },
          ...agentFlags,
          ...stageFlags('present'),
          material: { type: 'string', multiple: true },
          'standards-dir': { type: 'string' },
          rounds: { type: 'string', default: '3' },
          'no-reorg': { type: 'boolean' },
          'compact-window': { type: 'string', default: '36' },
          'batch-min': { type: 'string', default: '22' },
          'batch-max': { type: 'string', default: '34' },
          concurrency: { type: 'string' },
          'state-dir': { type: 'string' },
          'retry-output-tokens': { type: 'string' },
          watch: { type: 'boolean' },
          finish: { type: 'boolean' },
          language: { type: 'string' },
          'poll-ms': { type: 'string' },
          'no-serve': { type: 'boolean' },
          port: { type: 'string' },
          details: { type: 'string', multiple: true },
          'no-details': { type: 'boolean' },
          'details-only': { type: 'boolean' },
          service: { type: 'boolean' },
          'no-service': { type: 'boolean' },
          profile: { type: 'string' },
        },
      }),
      v = parsed.values,
      [format, file] = parsed.positionals;
    if (v.help) {
      output.stdout(usage + serviceUsage);
      return 0;
    }
    const port = v.port === undefined ? undefined : Number(v.port);
    if (
      parsed.positionals.length !== 2 ||
      !file ||
      !v.out ||
      !isFormat(format) ||
      (v.watch && v.finish) ||
      (v.language !== undefined && !isLanguage(v.language)) ||
      (v['poll-ms'] !== undefined && !v.watch) ||
      (port !== undefined && (!Number.isSafeInteger(port) || port < 0 || port > 65535)) ||
      v.details?.some((id) => !/^[^\s\0]+$/u.test(id)) ||
      (v['details-only'] && (!v.resume || v.watch || v.finish)) ||
      (v['no-service'] && (v.service || v.profile !== undefined)) ||
      v.profile === ''
    ) {
      output.stderr(usage);
      return 2;
    }
    const binding = v.resume ? await readBinding(resolve(v.out)) : undefined;
    if (binding && v['no-service'])
      throw new Error('This analysis runs on the analysis service; resume it without --no-service');
    const settings = host.configuration ?? (await readConfig());
    if (
      !v['no-service'] &&
      (v.service ||
        v.profile !== undefined ||
        binding ||
        (host.serviceDefault && settings.service?.default === true))
    ) {
      const local = LOCAL_FLAGS.filter((flag) =>
        args.some((arg) => arg === flag || arg.startsWith(flag + '=')),
      );
      if (local.length)
        throw new Error(
          `${local.join(', ')} ${local.length > 1 ? 'do' : 'does'} not apply on the analysis service, whose profile chooses the agents; pass --no-service to analyze here`,
        );
      return await runServiceAnalysis(
        {
          format: format as AgentFormat,
          file,
          out: v.out,
          resume: !!v.resume,
          detailsOnly: !!v['details-only'],
          details: v.details ?? [],
          noDetails: !!v['no-details'],
          ...(v.language ? { language: v.language as Language } : {}),
          ...(v.profile ? { profile: v.profile } : {}),
          announce: async (directory) =>
            host.announce?.({
              directory,
              format: format as AgentFormat,
              source: resolve(file),
              mode: 'complete',
              serve: !v['no-serve'],
              ...(port !== undefined ? { port } : {}),
            }),
        },
        settings,
        output,
        signal,
      );
    }
    if (v['no-details'] && v.resume)
      throw new Error(
        '--no-details applies when an analysis starts; a resumed one keeps the detail cards it asked for',
      );
    // Following a growing log, and finishing one, read the original file instead of a copy.
    live = !!(v.watch || v.finish);
    watching = !!v.watch;
    const savedManifest = v.resume
      ? await readFile(join(resolve(v.out), 'analysis.manifest.json'), 'utf8').then(
          (text) => JSON.parse(text) as { mode?: string; language?: Language },
          () => undefined,
        )
      : undefined;
    if (!live && !v['details-only'] && savedManifest?.mode === 'live')
      throw new Error(
        'This analysis follows a live log; resume it with --watch, or with --finish once the agent has ended',
      );
    signal.throwIfAborted();
    const config = settings;
    // A resumed analysis keeps its language.
    const language: Language =
      (v.language as Language | undefined) ?? savedManifest?.language ?? config.language ?? 'en';
    const asked = v.details ?? [];
    /** The cards asked for before, with those this invocation asks for. */
    const ask = (before: DetailTargets): DetailTargets =>
      before === 'all' || asked.includes('all') ? 'all' : [...new Set([...before, ...asked])];
    // A resume replaces this with the cards its analysis asked for.
    let details = ask(!v['no-details'] && config.details === 'all' ? 'all' : []);
    const concurrency = v.concurrency ?? String(concurrencyOf(config).details);
    const agents = resolveAgents(config, {
      ...agentOverrides(v),
      present: agentOverride(v, 'present-'),
    });
    const { stages, services } = agents;
    const used = {
      label: stages.label,
      organize: v['no-reorg'] ? null : stages.organize,
      name: stages.name,
      present: stages.present,
    };
    const rounds = Number(v.rounds);
    if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 10)
      throw new Error('rounds must be 1–10');
    const compactWindow = Number(v['compact-window']);
    if (!Number.isSafeInteger(compactWindow) || compactWindow < 0)
      throw new Error('--compact-window must be a non-negative integer');
    const batch = { min: Number(v['batch-min']), max: Number(v['batch-max']) };
    if (
      !Number.isSafeInteger(batch.min) ||
      !Number.isSafeInteger(batch.max) ||
      batch.min < 1 ||
      batch.max < batch.min
    )
      throw new Error(
        '--batch-min and --batch-max must be integers with 1 ≤ --batch-min ≤ --batch-max',
      );
    presentationConfig({
      model: stages.present.model,
      directory: 'preflight',
      concurrency: Number(concurrency),
      ...(v['retry-output-tokens'] ? { retryOutputTokens: Number(v['retry-output-tokens']) } : {}),
    });

    // Freeze reference documents before the first model call. Downstream stages read these
    // snapshots even if the originals change during the run. The goal stage reads a copy of
    // the log that only ever grows.
    const inputPath = resolve(file),
      standards = await readStandards(v['standards-dir'], language);
    const inputs: Record<string, string | Uint8Array> = {};
    for (const [name, text] of Object.entries(standards)) inputs['inputs/standards/' + name] = text;
    const materialNames = new Set<string>();
    for (const path of v.material ?? []) {
      const name = basename(path);
      if (materialNames.has(name)) throw new Error('Duplicate material ' + name);
      materialNames.add(name);
      inputs['inputs/materials/' + name] = await readFile(path, 'utf8');
    }
    const manifest = {
      version: 4,
      agentConfiguration: 'user-v2',
      workflow: 'ops',
      format,
      sourcePath: inputPath,
      ...(live ? { mode: 'live' } : {}),
      language,
      // Absent in analyses from before the choice existed, which wrote every card.
      details: details as DetailTargets | undefined,
      engine: 'anyagent',
      agents: used,
      goals: { batch, compactWindow, reorg: !v['no-reorg'] },
      inputHashes: Object.fromEntries(
        Object.entries(inputs).map(([name, bytes]) => [name, digest(bytes)]),
      ),
      serviceBindings: serviceBindings(services),
    };
    directory = resolve(v.out);
    // Never hide the native authentication/session store inside publishable run records.
    if (
      v['state-dir'] &&
      (resolve(v['state-dir']) === directory || resolve(v['state-dir']).startsWith(directory + '/'))
    )
      throw new Error('--state-dir must be outside the analysis output directory');
    if (!v.resume) {
      await mkdir(dirname(directory), { recursive: true });
      await mkdir(directory);
    }
    const lockPath = join(directory, '.running');
    const handle = await open(lockPath, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST')
        throw new Error(
          'Analysis is locked: ' +
            lockPath +
            '. Stop its recorded process before removing a stale lock.',
          { cause: error },
        );
      throw error;
    });
    lock = lockPath;
    try {
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, started: new Date().toISOString() }),
      );
    } finally {
      await handle.close();
    }
    const manifestPath = join(directory, 'analysis.manifest.json');
    const snapshotPath = join(directory, SNAPSHOT);
    // Live analyses started before live runs kept a copy still follow the original.
    const copied = !live || !v.resume || (await exists(snapshotPath));
    // Only Cursor rewrites its logs. While the goal stage runs it may hold lines past its
    // checkpoint, so only a resume lets the copy follow a history changed after them.
    const refresh = (rebaseAfter?: number) =>
      syncSnapshot(
        inputPath,
        snapshotPath,
        format === 'cursor' ? cursorIncidental : undefined,
        rebaseAfter,
      );
    if (v.resume) {
      const saved = JSON.parse(await readFile(manifestPath, 'utf8')) as typeof manifest;
      if (saved.version !== manifest.version)
        throw new Error(
          `Analyses made before manifest version ${manifest.version} cannot be resumed; start this one again in a new output directory`,
        );
      if (!saved.language)
        throw new Error(
          'Analyses made before analyses recorded their language cannot be resumed; start this one again in a new output directory',
        );
      // Older analyses recorded a hash of the copy; it is checked against the original instead.
      const savedHashes = { ...saved.inputHashes };
      delete savedHashes[SNAPSHOT];
      // A complete analysis may go on as a live one; a live one is never resumed as complete.
      // Detail cards asked for later do not change what the analysis is.
      const comparable = (m: typeof manifest) => ({
        ...m,
        mode: undefined,
        details: undefined,
        agents: agentIdentity(m.agents, m.serviceBindings),
        serviceBindings: undefined,
      });
      if (
        identity(comparable({ ...saved, inputHashes: savedHashes })) !==
        identity(comparable(manifest))
      )
        throw new Error(
          'Resume input, materials, standards or models differ from the saved analysis; use a new output directory',
        );
      for (const [name, expected] of Object.entries(manifest.inputHashes))
        if (digest(await readFile(join(directory, name))) !== expected)
          throw new Error('Archived input was changed: ' + name);
      if (v['details-only']) {
        const check = await readFile(join(directory, 'session.goals.check.json'), 'utf8').then(
          (text) => JSON.parse(text) as { finished?: boolean },
          () => undefined,
        );
        if (!check?.finished)
          throw new Error(
            'Detail cards need a finished goal tree; continue or finish the analysis first',
          );
      }
      const before = saved.details ?? 'all';
      details = ask(before);
      const mode = watching ? 'live' : saved.mode;
      if (mode !== saved.mode || JSON.stringify(details) !== JSON.stringify(before))
        await writeJson(manifestPath, { ...saved, ...(mode ? { mode } : {}), details });
      if (copied && !v['details-only'])
        await refresh(format === 'cursor' ? await goalReadOffset(directory) : undefined);
    } else {
      for (const [name, bytes] of Object.entries(inputs)) {
        const path = join(directory, name);
        await mkdir(dirname(path), { recursive: true });
        await writeText(path, bytes);
      }
      await refresh();
      await writeJson(manifestPath, manifest);
    }
    verified = true;
    const state = async (status: string, extra: Record<string, unknown> = {}) =>
      writeJson(join(directory!, 'analysis.state.json'), { version: 1, phase, status, ...extra });
    const materialArgs = [...materialNames].flatMap((name) => [
      '--material',
      join(directory!, 'inputs/materials', name),
    ]);
    const stateArgs = v['state-dir'] ? ['--state-dir', resolve(v['state-dir'])] : [];
    const goals = join(directory, 'session.goals.json'),
      actions = join(directory, 'session.actions.jsonl'),
      events = join(directory, 'session.events.jsonl');
    const presentation = join(directory, 'session.presentation.json'),
      html = join(directory, 'session.html');
    const goalsDirectory = join(directory, 'goals'),
      presentationDirectory = join(directory, 'presentation');
    phase = v['details-only'] ? 'presentation' : 'goals';
    await state(watching ? 'watching' : 'running');
    close = await host.announce?.({
      directory,
      format: format as AnalysisStart['format'],
      source: inputPath,
      mode: live ? 'live' : 'complete',
      serve: !v['no-serve'],
      ...(port !== undefined ? { port } : {}),
    });
    signal.throwIfAborted();
    if (!v['details-only']) {
      output.stderr(
        watching
          ? 'Following the log: each batch is labeled and named as the agent works. Ctrl+C stops watching.\n'
          : 'Extracting actions, labeling goals batch by batch and naming the boxes…\n',
      );
      const goalOutput = stageOutput(output, 'Goals: ');
      exitCode = await runGoalAnalysis(
        [
          format!,
          copied ? snapshotPath : inputPath,
          '--out',
          goals,
          '--run-dir',
          goalsDirectory,
          '--standards-dir',
          join(directory, 'inputs/standards'),
          '--engine',
          'anyagent',
          '--language',
          language,
          ...(watching
            ? ['--watch', ...(v['poll-ms'] ? ['--poll-ms', v['poll-ms']] : [])]
            : ['--finish']),
          '--rounds',
          String(rounds),
          '--compact-window',
          String(compactWindow),
          '--batch-min',
          String(batch.min),
          '--batch-max',
          String(batch.max),
          ...(v['no-reorg'] ? ['--no-reorg'] : []),
          ...stateArgs,
          ...materialArgs,
          ...((await exists(join(goalsDirectory, 'manifest.json'))) ? ['--resume'] : []),
        ],
        goalOutput,
        {
          signal,
          agents,
          configuration: config,
          ...(copied ? { refreshInput: () => refresh() } : {}),
        },
      );
      if (exitCode !== 0)
        throw goalOutput.failed('Goal analysis', 'See goals/ and resume after resolving it.');
      exitCode = 1;
      signal.throwIfAborted();
    }
    if (!(await exists(goals)))
      throw new Error('No extractable actions were found in the input log');
    // Issues left in the final batch are recorded in the check file and do not hold up presentation.
    const check = JSON.parse(
      await readFile(join(directory, 'session.goals.check.json'), 'utf8'),
    ) as { finished: boolean };
    if (!check.finished)
      throw new Error('A finished goal snapshot is required before presentation');
    const snapshot = parseGoalSnapshot(JSON.parse(await readFile(goals, 'utf8')) as unknown);
    const actionData = parseActions(await lines(actions)),
      eventData = parseEvents(await lines(events));
    phase = 'presentation';
    const presenting = { actions: actionData.length, revision: snapshot.revision };
    await state('running', presenting);
    let written = Promise.resolve();
    const onProgress = (progress: StageProgress) => {
      written = written.then(() => state('running', { ...presenting, details: progress }));
    };
    // Asking for some cards writes those; the ones written before are kept as they are.
    const writing: DetailTargets =
      v['details-only'] && asked.length && !asked.includes('all') ? [...new Set(asked)] : details;
    output.stderr(
      writing === 'all'
        ? 'Generating three-turn detail cards and the offline HTML page…\n'
        : writing.length
          ? `Generating the three-turn detail cards of ${writing.length === 1 ? 'one block' : `${writing.length} blocks`} and the offline HTML page…\n`
          : 'Writing the offline HTML page without detail cards…\n',
    );
    const presentationOutput = stageOutput(output, 'Presentation: ');
    exitCode = await runPresentation(
      [
        goals,
        '--actions',
        actions,
        '--events',
        events,
        '--display',
        join(directory, 'session.goals.display.json'),
        '--out',
        presentation,
        '--run-dir',
        presentationDirectory,
        '--concurrency',
        concurrency,
        '--language',
        language,
        ...(writing === 'all'
          ? []
          : writing.length
            ? writing.flatMap((id) => ['--details', id])
            : ['--no-details']),
        ...stateArgs,
        ...materialArgs,
        ...(await sourceDirectory(directory).then((dir) => (dir ? ['--source-dir', dir] : []))),
        ...(v['retry-output-tokens'] ? ['--retry-output-tokens', v['retry-output-tokens']] : []),
        ...((await exists(join(presentationDirectory, 'manifest.json'))) ? ['--resume'] : []),
      ],
      presentationOutput,
      {
        signal,
        configuration: config,
        agent: { choice: stages.present, services },
        onProgress,
      },
    );
    await written;
    if (exitCode !== 0)
      throw presentationOutput.failed('Presentation', 'See presentation/ and use --resume.');
    exitCode = 1;
    signal.throwIfAborted();
    const final = parsePresentation(
      JSON.parse(await readFile(presentation, 'utf8')) as unknown,
      snapshot,
    );
    await writeAnalysisPage(directory, undefined, {}, config.theme);
    const hashes: Record<string, string> = {};
    for (const path of [goals, actions, events, presentation, html])
      hashes[basename(path)] = digest(await readFile(path));
    const report = {
      completed: true,
      output: html,
      runDirectory: directory,
      sessionId: snapshot.sessionId,
      actions: actionData.length,
      events: eventData.length,
      batches: snapshot.revision,
      goals: snapshot.goals.length,
      constraints: snapshot.constraints.length,
      cards: final.nodes.filter((n) => n.sections.length).length,
      details,
      detailRounds: 3,
      agents: used,
      hashes,
      records: {
        goals: 'goals/',
        presentation: 'presentation/',
        goalReport: 'session.goals.md',
        presentationReport: 'presentation/report.json',
      },
    };
    await writeJson(join(directory, 'analysis.report.json'), report);
    phase = 'complete';
    await state('complete', { output: html });
    output.stdout(JSON.stringify(report) + '\n');
    return 0;
  } catch (error) {
    const code = signal.aborted ? 130 : exitCode;
    const message = error instanceof Error ? error.message : String(error);
    if (verified && directory)
      await writeJson(join(directory, 'analysis.state.json'), {
        version: 1,
        phase,
        status: code !== 130 ? 'failed' : live ? 'stopped' : 'cancelled',
        exitCode: code,
        ...(code !== 130 ? { error: message } : {}),
      }).catch(() => {});
    if (!signal.aborted) output.stderr('TraceMetis: ' + message + '\n');
    else if (verified && watching)
      output.stderr(
        'Stopped watching; the tree so far is saved. Continue with --resume --watch, or complete it with --resume --finish.\n',
      );
    return code;
  } finally {
    controller.abort();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    if (lock) await unlink(lock);
    await close?.().catch(() => {});
  }
}

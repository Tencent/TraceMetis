import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, join, sep } from 'node:path';
import {
  defaultPresentation,
  languageOf,
  localeOf,
  parsePresentation,
  validateSessionView,
  type Action,
  type GoalSnapshot,
  type Presentation,
  type SessionView,
  type TraceEvent,
} from '@tracemetis/runtime';
import { acceptedDetails, wantsDetail } from '@tracemetis/presentation';
import { documentFacts, extractSubagents } from '@tracemetis/trajectory';
import {
  renderStaticPage,
  viewAnalysis,
  type AgentFormat,
  type AgentUsage,
  type AnalysisData,
  type AnalysisStage,
  type AnalysisSummary,
  type ServiceBinding,
  type SubagentSummary,
  type Theme,
} from '@tracemetis/web';
import { RunReader } from './frames.js';
import { writeText } from './goal-run.js';

/**
 * Names the analysis service an analysis runs on, and its ID there once the log is uploaded.
 * It stays on this computer: the service's files are copied beside it.
 */
export const SERVICE_BINDING = 'analysis.service.json';

export interface ServiceBindingFile extends ServiceBinding {
  /** Size and change time of the log when it was last uploaded. */
  readonly uploaded?: { readonly size: number; readonly mtimeMs: number };
}

export const analysisPaths = (directory: string) => ({
  manifest: join(directory, 'analysis.manifest.json'),
  state: join(directory, 'analysis.state.json'),
  goalState: join(directory, 'session.goals.state.json'),
  lock: join(directory, '.running'),
  run: join(directory, 'goals'),
  presentation: join(directory, 'session.presentation.json'),
  presentationRun: join(directory, 'presentation'),
  page: join(directory, 'session.html'),
  service: join(directory, SERVICE_BINDING),
});

interface AgentRecord {
  readonly client: string;
  readonly model?: string;
  readonly provider?: string;
  readonly effort?: string;
  readonly reportedModel?: string;
}

const STAGE_ORDER: readonly AnalysisStage[] = ['label', 'organize', 'name', 'present'];

export interface AnalysisManifest {
  readonly format?: AgentFormat;
  readonly sourcePath?: string;
  readonly mode?: 'live';
  readonly language?: 'en' | 'zh';
  /** A stage the analysis skips is null. */
  readonly agents?: Readonly<Partial<Record<AnalysisStage, AgentRecord | null>>>;
  /** Blocks it writes detail cards for; absent in analyses from before the choice, which write all. */
  readonly details?: 'all' | readonly string[];
  /** Archived inputs by path inside the analysis directory. */
  readonly inputHashes?: Readonly<Record<string, string>>;
}

export interface AnalysisStatus {
  readonly phase?: string;
  readonly status?: string;
  /** Detail cards written so far during the presentation phase. */
  readonly details?: { readonly done: number; readonly total: number; readonly failed: number };
  readonly error?: string;
  readonly exitCode?: number;
}

export interface GoalStatus {
  readonly observedActions?: number;
  readonly actions?: number;
  readonly batches?: number;
  readonly goals?: number;
  readonly finished?: boolean;
  /** The batch in progress and its stage. */
  readonly current?: {
    readonly stage: 'label' | 'organize' | 'name';
    readonly from: number;
    readonly to: number;
  };
  /** Goal stages with the models their calls reported. */
  readonly agents?: Readonly<Partial<Record<AnalysisStage, AgentRecord>>>;
}

/** Each stage's agent and model, with the model the backend reported once it has. */
export function agentUsage(files: Pick<AnalysisFiles, 'manifest' | 'goals'>): AgentUsage[] {
  const planned = files.manifest?.agents;
  if (!planned) return [];
  return STAGE_ORDER.flatMap((stage) => {
    const choice = planned[stage];
    if (!choice || typeof choice.client !== 'string') return [];
    const reported = files.goals?.agents?.[stage]?.reportedModel;
    const pick = <K extends keyof AgentRecord>(key: K) =>
      typeof choice[key] === 'string' ? { [key]: choice[key] } : {};
    return [
      {
        stage,
        client: choice.client,
        ...pick('model'),
        ...pick('provider'),
        ...pick('effort'),
        ...(reported && reported !== choice.model ? { reportedModel: reported } : {}),
      },
    ];
  });
}

export interface AnalysisFiles {
  readonly manifest?: AnalysisManifest;
  readonly state?: AnalysisStatus;
  readonly goals?: GoalStatus;
  /** A process holds the analysis lock and is still alive. */
  readonly active: boolean;
  readonly page: boolean;
  readonly updatedAt?: string;
  /** It runs on an analysis service. */
  readonly service?: ServiceBindingFile;
}

async function optional<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    // A writer replaces files by rename, so a parse error is a torn read; try next time.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError)
      return undefined;
    throw error;
  }
}

export function alive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function readAnalysisFiles(directory: string): Promise<AnalysisFiles> {
  const paths = analysisPaths(directory);
  const [manifest, state, goals, lock, service] = await Promise.all([
    optional<AnalysisManifest>(paths.manifest),
    optional<AnalysisStatus>(paths.state),
    optional<GoalStatus>(paths.goalState),
    optional<{ pid?: number }>(paths.lock),
    optional<ServiceBindingFile>(paths.service),
  ]);
  const times = await Promise.all(
    [paths.state, paths.goalState].map((path) =>
      stat(path).then(
        (s) => s.mtimeMs,
        () => 0,
      ),
    ),
  );
  const page = await stat(paths.page).then(
    () => true,
    () => false,
  );
  const latest = Math.max(...times);
  return {
    ...(manifest ? { manifest } : {}),
    ...(state ? { state } : {}),
    ...(goals ? { goals } : {}),
    active: alive(lock?.pid),
    page,
    ...(latest ? { updatedAt: new Date(latest).toISOString() } : {}),
    ...(typeof service?.url === 'string' ? { service } : {}),
  };
}

/** The agent's working directory recorded by the goal stage, which shortens file paths. */
export async function sourceDirectory(directory: string): Promise<string | undefined> {
  const checkpoint = await optional<{ sourceDirectory?: unknown }>(
    join(analysisPaths(directory).run, 'checkpoint.json'),
  );
  return typeof checkpoint?.sourceDirectory === 'string' ? checkpoint.sourceDirectory : undefined;
}

/** How many bytes of the log copy the goal stage has read and committed; 0 before its first batch. */
export async function goalReadOffset(directory: string): Promise<number> {
  const checkpoint = await optional<{ cursor?: unknown }>(
    join(analysisPaths(directory).run, 'checkpoint.json'),
  );
  if (typeof checkpoint?.cursor !== 'string') return 0;
  const offset = (JSON.parse(checkpoint.cursor) as { offset?: unknown }).offset;
  if (!Number.isSafeInteger(offset) || (offset as number) < 0)
    throw new Error('The goal checkpoint has no valid read position');
  return offset as number;
}

export interface PresentationState {
  readonly presentation?: Presentation;
  /** Targets whose detail card is asked for and not written yet. */
  readonly pending: readonly string[];
  /** Targets without a detail card that the analysis has not asked for, or whose card failed. */
  readonly skipped: readonly string[];
}

/**
 * Detail cards for the latest tree. Until the presentation phase has written every card the
 * analysis asks for, the cards accepted so far are merged into the display titles and
 * conclusions; the rest are pending.
 */
export async function readPresentation(
  directory: string,
  snapshot: GoalSnapshot,
  input: { readonly actions: readonly Action[]; readonly events: readonly TraceEvent[] },
): Promise<PresentationState> {
  const paths = analysisPaths(directory);
  const details = (await optional<AnalysisManifest>(paths.manifest))?.details;
  const asked = wantsDetail(snapshot, details === 'all' ? undefined : details);
  // Cards that failed every attempt were skipped; writing them again is a new request.
  const report = await optional<{ errors?: { target?: unknown }[] }>(
    join(paths.presentationRun, 'nodes', 'report.json'),
  );
  const failed = new Set((report?.errors ?? []).map((e) => e.target));
  const wanted = (id: string) => asked(id) && !failed.has(id);
  const split = (presentation: Presentation): PresentationState => {
    const missing = presentation.nodes.filter((n) => !n.sections.length).map((n) => n.target.id);
    return {
      presentation,
      pending: missing.filter(wanted),
      skipped: missing.filter((id) => !wanted(id)),
    };
  };
  const none: PresentationState = { pending: [], skipped: [] };
  let finished: PresentationState | undefined;
  const saved = await optional<unknown>(paths.presentation);
  if (saved !== undefined)
    try {
      finished = split(parsePresentation(saved, snapshot));
      if (!finished.pending.length) return finished;
      // Cards asked for since it was written come from the run that writes them.
    } catch {
      // A presentation of an older revision no longer matches; try the unfinished run.
    }
  const display = await optional<unknown>(join(paths.presentationRun, 'display.presentation.json'));
  if (display === undefined) return finished ?? none;
  try {
    const base = parsePresentation(display, snapshot);
    const manifest = await optional<{ sourcePaths?: unknown }>(
      join(paths.presentationRun, 'manifest.json'),
    );
    const materialDirectory = join(directory, 'inputs', 'materials') + sep;
    const materials: Record<string, string> = Object.create(null);
    for (const path of Array.isArray(manifest?.sourcePaths) ? manifest.sourcePaths : [])
      if (typeof path === 'string' && path.startsWith(materialDirectory))
        materials[basename(path)] = await readFile(path, 'utf8');
    const { presentation } = await acceptedDetails(join(paths.presentationRun, 'nodes'), {
      'analysis.snapshot': snapshot,
      'trace.actions': input.actions,
      'trace.events': input.events,
      'presentation.materials': materials,
      'presentation.display': base,
      ...(input.events.length
        ? {
            'presentation.files': documentFacts(
              input.events,
              input.actions,
              await sourceDirectory(directory),
              languageOf(base.locale),
            ),
          }
        : {}),
    });
    return split(parsePresentation(presentation, snapshot));
  } catch {
    return finished ?? none;
  }
}

/** Accepted cards of an unfinished presentation phase, for change detection. */
export async function acceptedCards(directory: string): Promise<string> {
  const nodes = join(analysisPaths(directory).presentationRun, 'nodes');
  const names = await readdir(nodes).catch(() => [] as string[]);
  const found = await Promise.all(
    names.map((name) =>
      stat(join(nodes, name, 'accepted.json')).then(
        (info) => name + '@' + info.mtimeMs,
        () => '',
      ),
    ),
  );
  return found.filter(Boolean).sort().join(',');
}

/**
 * The analysis as an exportable view with its timeline. An unfinished analysis shows its
 * latest committed tree with the detail cards written so far. Events keep their `source`,
 * whose `uri` is the log they were read from, usually a local file URL.
 */
export async function analysisView(directory: string, reader?: RunReader): Promise<SessionView> {
  const run = reader ?? new RunReader(analysisPaths(directory).run);
  const { frames } = await run.read(false);
  const last = frames.at(-1);
  if (!last) throw new Error('The analysis has no committed batch yet');
  const { events, actions } = await run.latestInput();
  const snapshot = last.snapshot;
  const manifest = await optional<AnalysisManifest>(analysisPaths(directory).manifest);
  const presentation =
    (await readPresentation(directory, snapshot, { events, actions })).presentation ??
    defaultPresentation(snapshot, localeOf(manifest?.language ?? 'en'));
  const view: SessionView = {
    sessionId: snapshot.sessionId,
    events,
    actions,
    snapshot,
    presentation,
    timeline: frames,
  };
  validateSessionView(view);
  return view;
}

/**
 * The same analysis and theme always render the same bytes, so a resumed run reproduces its
 * page and the report hash. The page leaves out model reasoning and the analysis directory's
 * path, but embeds every other event as recorded: each event's source URI, which can be a local log
 * path, and the tool inputs and outputs, which can name local files and contain their text.
 */
export async function renderAnalysisPage(
  directory: string,
  summary: Partial<AnalysisSummary> = {},
  reader?: RunReader,
  extra?: {
    readonly subagents?: readonly SubagentSummary[];
    readonly childAnalyses?: readonly AnalysisData[];
    readonly theme?: Theme | undefined;
  },
): Promise<string> {
  const view = await analysisView(directory, reader);
  const agents = summary.agents ?? agentUsage(await readAnalysisFiles(directory));
  const root = view.snapshot.goals.find((goal) => goal.parentId === null);
  const named = root && (view.timeline?.at(-1)?.labels[root.id]?.title ?? root.title);
  const title =
    summary.title ?? (named ? `${named} · TraceMetis` : 'TraceMetis · ' + basename(directory));
  const { id, mode, state, format, phase } = summary;
  let fallbackSubagents: readonly SubagentSummary[] = [];
  if (!extra?.subagents) {
    try {
      fallbackSubagents = extractSubagents(view.actions, view.events).map(
        (sa): SubagentSummary => ({
          id: sa.id,
          actionIndex: sa.actionIndex,
          ...(sa.reportActionIndex !== undefined
            ? { reportActionIndex: sa.reportActionIndex }
            : {}),
          ...(sa.agentType ? { agentType: sa.agentType } : {}),
          description: sa.description,
          ...(sa.nativeAgentId ? { nativeAgentId: sa.nativeAgentId } : {}),
          ...(sa.model ? { model: sa.model } : {}),
          status: sa.status,
          ...(sa.prompt ? { prompt: sa.prompt } : {}),
          ...(sa.report ? { report: sa.report } : {}),
          ...(sa.usage ? { stats: { ...sa.usage } } : {}),
        }),
      );
    } catch {
      fallbackSubagents = [];
    }
  }
  const subagents: readonly SubagentSummary[] = extra?.subagents ?? fallbackSubagents;
  return renderStaticPage({
    title,
    generatedAt: view.timeline?.at(-1)?.committedAt ?? new Date().toISOString(),
    analyses: [
      viewAnalysis(
        view,
        {
          title,
          ...(id ? { id } : {}),
          ...(mode ? { mode } : {}),
          ...(state ? { state } : {}),
          ...(format ? { format } : {}),
          ...(phase ? { phase } : {}),
          ...(agents.length ? { agents } : {}),
        },
        subagents,
      ),
      ...(extra?.childAnalyses ?? []),
    ],
    theme: extra?.theme,
  });
}

export async function writeAnalysisPage(
  directory: string,
  out = analysisPaths(directory).page,
  summary: Partial<AnalysisSummary> = {},
  theme?: Theme,
): Promise<string> {
  await writeText(out, await renderAnalysisPage(directory, summary, undefined, { theme }));
  return out;
}

import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { diskSize } from '@tracemetis/local-store';
import type { DiscoveredTrace } from '@tracemetis/runtime';
import {
  antigravityHead,
  antigravityRoots,
  antigravitySource,
  claudeCodeRoots,
  claudeCodeSource,
  claudeHead,
  codexHead,
  codexRoots,
  codexSource,
  cursorChatTitle,
  cursorHead,
  cursorRoots,
  cursorSource,
  piHead,
  piRoots,
  piSource,
  workbuddyHead,
  workbuddyRoots,
  workbuddySource,
  type TraceHead,
  type TrajectorySession,
} from '@tracemetis/trajectory';
import {
  AGENT_FORMATS,
  AGENT_NAMES,
  HostError,
  type AgentFormat,
  type ConsentState,
  type ConversionSummary,
  type PathCompletion,
  type RemoteSource,
  type ScanProgress,
  type SessionCounts,
  type SessionEntry,
  type SshTarget,
} from '@tracemetis/web';
import { environmentFailure } from './environment.js';
import { writeJson } from './goal-run.js';
import { expandHome } from './paths.js';
import {
  completeRemotePath,
  cursorWorkspaces,
  filesInScope,
  isOwnWorkspace,
  listRemote,
  mirrorFiles,
  mirrorName,
  mirrorPath,
  ownAgentsDirectory,
  pruneOwnClaudeProjects,
  remotePathOf,
  sshTargets,
  statRemote,
  type SshOptions,
} from './ssh.js';
import { convertTrajectory, removeConversions, type Conversion } from './trajectory.js';

const sources = {
  'claude-code': claudeCodeSource,
  codex: codexSource,
  cursor: cursorSource,
  workbuddy: workbuddySource,
  antigravity: antigravitySource,
  pi: piSource,
} as const satisfies Record<AgentFormat, unknown>;
const formats = AGENT_FORMATS;
const defaultRoots = {
  'claude-code': claudeCodeRoots,
  codex: codexRoots,
  cursor: cursorRoots,
  workbuddy: workbuddyRoots,
  antigravity: antigravityRoots,
  pi: piRoots,
} as const satisfies Record<AgentFormat, unknown>;
const heads = {
  'claude-code': claudeHead,
  codex: codexHead,
  cursor: cursorHead,
  workbuddy: workbuddyHead,
  antigravity: antigravityHead,
  pi: piHead,
} as const satisfies Record<AgentFormat, (path: string, signal: AbortSignal) => unknown>;

export interface LibraryOptions {
  readonly workDirectory: string;
  /** Directories to scan per agent instead of each agent's home. */
  readonly roots?: Partial<Record<AgentFormat, readonly string[]>>;
  /** Sessions a scan converts at once, asked when a scan starts; 8 when omitted. */
  readonly concurrency?: () => Promise<number>;
  /** Which sessions a scan converts and lists, asked when the library opens and a scan starts. */
  readonly scope?: () => Promise<ScanScope>;
  /** How SSH hosts are reached; the user's ssh and configuration when omitted. */
  readonly ssh?: SshOptions;
  /** `sources` says that the directories a scan reads changed. */
  readonly onChange: (change: 'sessions' | 'scan' | 'consent' | 'sources') => void;
}

/**
 * A scan converts the logs of `agents` written in the last `days` days, read from the folders
 * `sources` names for an agent instead of its own. Sessions with no more actions than
 * `moreActionsThan` are not listed, unless they were added by path, are followed or have
 * analyses.
 */
export interface ScanScope {
  readonly days: number;
  readonly moreActionsThan: number;
  readonly agents: readonly AgentFormat[];
  /** Absolute, or starting with `~`. */
  readonly sources?: Partial<Record<AgentFormat, readonly string[]>>;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Without a scope, every log is converted and every session listed. */
const UNSCOPED: ScanScope = { days: Infinity, moreActionsThan: -1, agents: AGENT_FORMATS };

/** What a clean-up freed, or would free; see `SessionLibrary.cleanUp`. */
export interface LibraryCleanUp {
  readonly sessions: number;
  readonly cacheBytes: number;
  readonly mirrors: number;
  readonly mirrorBytes: number;
}

/** What a session's log converts to, in log order across the sessions the file holds. */
export interface SessionTrajectory {
  readonly entry: SessionEntry;
  readonly actions: TrajectorySession['actions'];
  readonly events: TrajectorySession['events'];
}

export const sessionId = (format: AgentFormat, path: string) =>
  createHash('sha256')
    .update(format + '\0' + pathToFileURL(path).href)
    .digest('hex')
    .slice(0, 16);

function summarize(conversion: Conversion, sizeBytes: number): ConversionSummary {
  let events = 0,
    actions = 0,
    userMessages = 0,
    characters = 0;
  for (const session of conversion.sessions) {
    events += session.events.length;
    actions += session.actions.length;
    userMessages += session.actions.filter((a) => a.kind === 'user').length;
    // Labeling prompts truncate long tool output; the estimate follows that.
    for (const event of session.events)
      characters += Math.min(
        4000,
        (event.text?.length ?? 0) + (event.payload ? JSON.stringify(event.payload).length : 0),
      );
  }
  return {
    revision: conversion.revision,
    sessions: conversion.sessions.length,
    events,
    actions,
    userMessages,
    characters,
    sizeBytes,
    convertedAt: new Date().toISOString(),
  };
}

function without<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const copy: Partial<T> = { ...value };
  delete copy[key];
  return copy as Omit<T, K>;
}

/** Why an entry cannot be analyzed, or undefined when it can. */
export function blocked(entry: SessionEntry): string | undefined {
  if (entry.error) return entry.error;
  if (!entry.conversion) return 'The session has not been converted yet.';
  if (entry.conversion.sessions > 1)
    return 'The file holds several sessions; analyses take one session per file.';
  if (!entry.conversion.actions) return 'The session has no actions to analyze.';
  return undefined;
}

/**
 * Whether a session ran where TraceMetis runs its agents: below one of `roots`, or in the
 * workspace of one of them wherever its state directory is.
 */
function ownedBy(directory: string | undefined, roots: readonly string[], separator: string) {
  return (
    !!directory &&
    (isOwnWorkspace(directory) ||
      roots.some((root) => directory === root || directory.startsWith(root + separator)))
  );
}

/** The Cursor project folder a transcript path on a host is in. */
function cursorProject(path: string): string | undefined {
  const parts = path.split('/');
  const at = parts.lastIndexOf('agent-transcripts');
  return at > 0 ? parts[at - 1] : undefined;
}

/**
 * The local list of agent sessions. Scanning needs the user's consent; it reads logs on this
 * machine, or on an SSH host the user picks, and stores converted copies in the work directory.
 * A host's logs are copied to `<work>/remote/<host>` first, so they convert, and later analyze
 * and follow, like local ones.
 */
export class SessionLibrary {
  private readonly entries = new Map<string, SessionEntry>();
  private readonly directory: string;
  /** Workspaces of Cursor projects on SSH hosts, by `<host>\0<project folder>`. */
  private readonly workspaces = new Map<string, string>();
  private progress: ScanProgress = { state: 'idle', found: 0, converted: 0, failed: 0, pending: 0 };
  private consentState: ConsentState = { decided: false, granted: false };
  private job: Promise<void> | undefined;
  private readonly abort = new AbortController();
  private saving: Promise<void> = Promise.resolve();
  private lastProgress = 0;
  private readonly watchers = new Set<(progress: ScanProgress) => void>();
  /** Sessions TraceMetis itself started, such as labelers, run in these directories. */
  private readonly ownDirectories: readonly string[];
  private opened:
    | (Omit<SessionTrajectory, 'entry'> & { readonly id: string; readonly sizeBytes: number })
    | undefined;
  private range: ScanScope = UNSCOPED;
  /** Conversions write the stores a clean-up removes from, so the two never overlap. */
  private cleaning: Promise<unknown> | undefined;
  private readonly converting = new Set<Promise<unknown>>();

  private constructor(private readonly options: LibraryOptions) {
    this.directory = join(options.workDirectory, 'sessions');
    this.ownDirectories = [
      ...new Set([join(options.workDirectory, 'agents'), join(homedir(), '.tracemetis', 'agents')]),
    ];
  }

  static async open(options: LibraryOptions): Promise<SessionLibrary> {
    const library = new SessionLibrary(options);
    await mkdir(library.directory, { recursive: true, mode: 0o700 });
    try {
      const index = JSON.parse(await readFile(join(library.directory, 'index.json'), 'utf8')) as {
        sessions?: SessionEntry[];
      };
      for (const entry of index.sessions ?? []) library.entries.set(entry.id, entry);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      library.consentState = JSON.parse(
        await readFile(join(library.directory, 'consent.json'), 'utf8'),
      ) as ConsentState;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    library.range = (await options.scope?.().catch(() => undefined)) ?? UNSCOPED;
    return library;
  }

  /** Reads the scope again; the sessions listed follow its action threshold at once. */
  async rescope(): Promise<ScanScope> {
    const range = (await this.options.scope?.().catch(() => undefined)) ?? this.range;
    const listed = range.moreActionsThan !== this.range.moreActionsThan;
    const roots = JSON.stringify(this.scanRoots);
    this.range = range;
    if (listed) this.options.onChange('sessions');
    if (JSON.stringify(this.scanRoots) !== roots) this.options.onChange('sources');
    return range;
  }

  /** Converted sessions that are too short are kept, so a scan does not convert them again. */
  private listed(entry: SessionEntry): boolean {
    return (
      entry.origin === 'import' ||
      !!entry.follow ||
      entry.analyses.length > 0 ||
      !entry.conversion ||
      entry.conversion.actions > this.range.moreActionsThan
    );
  }

  /** The sessions to show, newest first: those the scope's action threshold lets through. */
  visible(): SessionEntry[] {
    return this.list().filter((entry) => this.listed(entry));
  }

  get consent(): ConsentState {
    return this.consentState;
  }

  get scanProgress(): ScanProgress {
    return this.progress;
  }

  /** Where each agent keeps its sessions, which a scan reads unless the scope names others. */
  get defaultScanRoots(): Readonly<Record<AgentFormat, readonly string[]>> {
    return this.rootsBy((format) => this.options.roots?.[format]);
  }

  /** The directories a scan reads, so the consent request can name them exactly. */
  get scanRoots(): Readonly<Record<AgentFormat, readonly string[]>> {
    return this.rootsBy((format) => this.range.sources?.[format] ?? this.options.roots?.[format]);
  }

  private rootsBy(chosen: (format: AgentFormat) => readonly string[] | undefined) {
    const roots = (format: AgentFormat) =>
      chosen(format)?.map((root) => resolve(expandHome(root))) ?? defaultRoots[format]();
    return {
      'claude-code': roots('claude-code'),
      codex: roots('codex'),
      cursor: roots('cursor'),
      workbuddy: roots('workbuddy'),
      antigravity: roots('antigravity'),
      pi: roots('pi'),
    };
  }

  list(): SessionEntry[] {
    return [...this.entries.values()].sort((a, b) =>
      (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''),
    );
  }

  get counts(): SessionCounts {
    const counts: Partial<Record<AgentFormat, number>> = {};
    for (const entry of this.entries.values())
      if (this.listed(entry)) counts[entry.format] = (counts[entry.format] ?? 0) + 1;
    return counts;
  }

  get(id: string): SessionEntry | undefined {
    return this.entries.get(id);
  }

  async setConsent(granted: boolean): Promise<ConsentState> {
    this.consentState = { decided: true, granted, decidedAt: new Date().toISOString() };
    await writeJson(join(this.directory, 'consent.json'), this.consentState);
    this.options.onChange('consent');
    return this.consentState;
  }

  private get ssh(): SshOptions {
    return this.options.ssh ?? {};
  }

  /** The hosts of the user's SSH configuration. */
  targets(): Promise<SshTarget[]> {
    return sshTargets(this.ssh);
  }

  /** Only hosts the user's SSH configuration names are reached. */
  async checkTarget(target: string): Promise<void> {
    if (!(await this.targets()).some((t) => t.name === target))
      throw new HostError(`${target} is not a host in your SSH configuration`, 404);
  }

  private mirror(target: string): string {
    return join(this.options.workDirectory, 'remote', mirrorName(target));
  }

  /**
   * Starts a scan in the background, of this computer or of the SSH host `target`, or returns
   * the one in progress. Check `target` with `checkTarget` first.
   */
  scan(target?: string): ScanProgress {
    if (!this.consentState.granted)
      throw new HostError('Allow scanning first; nothing is read without your consent.', 403);
    if (this.cleaning && !this.job)
      throw new HostError('Wait for the clean-up to finish before scanning.', 409);
    this.job ??= this.runScan(target).finally(() => {
      this.job = undefined;
    });
    return this.progress;
  }

  /** Scans and waits, for the command line. */
  async scanAndWait(
    onProgress?: (progress: ScanProgress) => void,
    target?: string,
  ): Promise<ScanProgress> {
    if (target) await this.checkTarget(target);
    if (onProgress) this.watchers.add(onProgress);
    try {
      this.scan(target);
      await this.job;
    } finally {
      if (onProgress) this.watchers.delete(onProgress);
    }
    return this.progress;
  }

  /** The folders and session logs a partly typed path on an SSH host can continue with. */
  async completeRemote(path: string, target: string): Promise<PathCompletion> {
    await this.checkTarget(target);
    return completeRemotePath(target, path, this.ssh, this.abort.signal);
  }

  async close(): Promise<void> {
    this.abort.abort();
    await this.job?.catch(() => {});
    await this.saving;
  }

  private report(progress: Partial<ScanProgress>, force = false) {
    this.progress = { ...this.progress, ...progress };
    const now = Date.now();
    if (force || now - this.lastProgress > 200) {
      this.lastProgress = now;
      this.options.onChange('scan');
      for (const watcher of this.watchers) watcher(this.progress);
    }
  }

  private own(directory: string | undefined): boolean {
    return ownedBy(directory, this.ownDirectories, sep);
  }

  /**
   * Takes the sessions of TraceMetis's own agents that `own` picks off the list, with their
   * conversions: scans before their state directory was recognized listed them. Sessions
   * added by path, followed or analyzed stay.
   */
  private async forget(own: (entry: SessionEntry) => boolean): Promise<void> {
    const gone = this.list().filter(
      (entry) => entry.origin === 'scan' && !entry.follow && !entry.analyses.length && own(entry),
    );
    if (!gone.length) return;
    const run = Promise.allSettled([...this.converting]).then(() =>
      removeConversions(gone, this.options.workDirectory),
    );
    this.cleaning = run;
    try {
      await run;
    } finally {
      this.cleaning = undefined;
    }
    for (const entry of gone) this.entries.delete(entry.id);
    if (this.opened && !this.entries.has(this.opened.id)) this.opened = undefined;
  }

  private save(): Promise<void> {
    const sessions = this.list();
    this.saving = this.saving
      .catch(() => {})
      .then(() => writeJson(join(this.directory, 'index.json'), { version: 1, sessions }));
    return this.saving;
  }

  private async runScan(target?: string): Promise<void> {
    const signal = this.abort.signal;
    this.progress = {
      state: target ? 'copying' : 'discovering',
      ...(target ? { target, current: target } : {}),
      found: 0,
      converted: 0,
      failed: 0,
      pending: 0,
      startedAt: new Date().toISOString(),
    };
    this.report({}, true);
    try {
      const range = await this.rescope();
      const todo = target
        ? await this.discoverRemote(target, range, signal)
        : await this.discoverLocal(range, signal);
      await this.save();
      this.options.onChange('sessions');
      this.report({ state: 'converting', pending: todo.length }, true);
      let converted = 0,
        failed = 0,
        lastSave = Date.now();
      const queue = [...todo];
      const count = (await this.options.concurrency?.().catch(() => undefined)) ?? 8;
      const worker = async () => {
        for (let entry = queue.shift(); entry; entry = queue.shift()) {
          signal.throwIfAborted();
          this.report({ current: entry.title ?? entry.path });
          const result = (
            await this.convert(entry, signal).catch((error: unknown) => {
              queue.length = 0;
              throw error;
            })
          ).entry;
          if (result.error) failed++;
          else converted++;
          this.report({ converted, failed });
          if (Date.now() - lastSave > 2000) {
            lastSave = Date.now();
            await this.save();
            this.options.onChange('sessions');
          }
        }
      };
      // Every worker stops before the scan reports, so none still writes after a failure.
      const workers = await Promise.allSettled(
        Array.from({ length: Math.min(count, queue.length) }, worker),
      );
      const failure = workers.find((w) => w.status === 'rejected');
      if (failure) throw failure.reason;
      this.progress = {
        ...without(this.progress, 'current'),
        state: 'done',
        finishedAt: new Date().toISOString(),
      };
    } catch (error) {
      const rest = without(this.progress, 'current');
      this.progress = signal.aborted
        ? { ...rest, state: 'cancelled', finishedAt: new Date().toISOString() }
        : {
            ...rest,
            state: 'failed',
            error: error instanceof Error ? error.message : String(error),
            finishedAt: new Date().toISOString(),
          };
    } finally {
      await this.save();
      this.options.onChange('sessions');
      this.report({}, true);
    }
  }

  /**
   * Whether a scan takes a log: one of the scope's agents wrote it within its days. Logs added
   * by path or followed are kept up to date whatever their age.
   */
  private inScope(format: AgentFormat, trace: DiscoveredTrace, range: ScanScope): boolean {
    const old = this.entries.get(sessionId(format, fileURLToPath(trace.source.uri)));
    if (old?.origin === 'import' || old?.follow) return true;
    const written = Date.parse(trace.updatedAt ?? '');
    return !(written < Date.now() - range.days * DAY_MS);
  }

  /** Lists the sessions on this computer; returns those to convert. */
  private async discoverLocal(range: ScanScope, signal: AbortSignal): Promise<SessionEntry[]> {
    await this.forget((entry) => !entry.remote && this.own(entry.directory));
    const todo: SessionEntry[] = [];
    let found = 0;
    const scanRoots = this.scanRoots;
    for (const format of formats) {
      if (!range.agents.includes(format)) continue;
      const roots = scanRoots[format].map((root) => pathToFileURL(root).href);
      for await (const trace of sources[format].discover!({ roots }, { signal })) {
        if (this.own(trace.directory) || !this.inScope(format, trace, range)) continue;
        const entry = this.merge(format, trace, 'scan');
        found++;
        if (this.stale(entry)) todo.push(entry);
        this.report({ found, current: entry.title ?? entry.path });
      }
    }
    return todo;
  }

  /**
   * Lists the session logs on an SSH host, copies what is new, and finds the sessions among
   * the copies as a local scan finds them. Logs added from the host by path are copied again
   * too, wherever they are. Returns the sessions to convert.
   */
  private async discoverRemote(
    target: string,
    range: ScanScope,
    signal: AbortSignal,
  ): Promise<SessionEntry[]> {
    const mirror = this.mirror(target);
    const listing = await listRemote(target, this.ssh, signal);
    await pruneOwnClaudeProjects(mirror, listing.roots['claude-code'], listing.home);
    const own = [ownAgentsDirectory(listing.home)];
    await this.forget(
      (entry) => entry.remote?.target === target && ownedBy(entry.directory, own, '/'),
    );
    const added = this.list().filter(
      (e) => e.remote?.target === target && (e.origin === 'import' || e.follow),
    );
    const files = filesInScope(listing, range.agents, Date.now() - range.days * DAY_MS);
    const listed = new Set(files.map((f) => f.path));
    for (const entry of added) {
      if (listed.has(entry.remote!.path)) continue;
      const log = await statRemote(target, entry.remote!.path, this.ssh, signal).catch(
        (error: unknown) => {
          if (signal.aborted) throw error;
          return undefined;
        },
      );
      if (log) files.push(log.file, ...log.related);
    }
    await mirrorFiles(target, files, mirror, this.ssh, signal, ({ current, ...copy }) =>
      this.report({ copy, ...(current ? { current } : {}) }),
    );
    // A copy that ends within the throttle would otherwise never show its totals.
    this.report({}, true);
    this.report({ state: 'discovering', current: target }, true);

    const todo: SessionEntry[] = [];
    const seen = new Set<string>();
    const cursor = new Map<string, string[]>();
    let found = 0;
    for (const format of formats) {
      const roots = listing.roots[format].map(
        (root) => pathToFileURL(mirrorPath(mirror, root)).href,
      );
      if (!roots.length || !range.agents.includes(format)) continue;
      for await (const trace of sources[format].discover!({ roots }, { signal })) {
        const path = remotePathOf(mirror, fileURLToPath(trace.source.uri));
        if (!path || !this.inScope(format, trace, range)) continue;
        if (ownedBy(trace.directory, own, '/')) continue;
        const project = format === 'cursor' ? cursorProject(path) : undefined;
        const entry = this.merge(
          format,
          format === 'cursor' ? await this.cursorDetails(target, trace, path) : trace,
          'scan',
          { target, path },
        );
        if (project) cursor.set(project, [...(cursor.get(project) ?? []), entry.id]);
        seen.add(entry.id);
        found++;
        if (this.stale(entry)) todo.push(entry);
        this.report({ found, current: entry.title ?? path });
      }
    }
    await this.resolveWorkspaces(target, [...cursor.keys()], signal);
    for (const [project, ids] of cursor) {
      const directory = this.workspaces.get(target + '\0' + project);
      if (!directory) continue;
      for (const id of ids) {
        const entry = this.entries.get(id);
        if (entry && entry.directory !== directory) this.entries.set(id, { ...entry, directory });
      }
    }
    for (const entry of added) {
      if (seen.has(entry.id)) continue;
      const info = await stat(entry.path).catch(() => undefined);
      if (!info) continue;
      const kept = this.entries.get(entry.id) ?? entry;
      const next: SessionEntry = {
        ...without(kept, 'error'),
        ...(kept.error && kept.sizeBytes === info.size ? { error: kept.error } : {}),
        sizeBytes: info.size,
        updatedAt: info.mtime.toISOString(),
      };
      this.entries.set(entry.id, next);
      found++;
      if (this.stale(next)) todo.push(next);
      this.report({ found });
    }
    return todo;
  }

  /**
   * The app on this computer keeps the name of a chat in a remote workspace; the host keeps
   * the workspace, found once per project folder.
   */
  private async cursorDetails(
    target: string,
    trace: DiscoveredTrace,
    path: string,
  ): Promise<DiscoveredTrace> {
    const title = await cursorChatTitle(basename(path, '.jsonl')).catch(() => undefined);
    const project = cursorProject(path);
    const directory = project && this.workspaces.get(target + '\0' + project);
    return {
      ...trace,
      ...(title && title !== trace.title
        ? { title, ...(trace.title ? { request: trace.title } : {}) }
        : {}),
      ...(directory ? { directory } : {}),
    };
  }

  /** A host that cannot be searched leaves the workspaces as the copies tell them. */
  private async resolveWorkspaces(
    target: string,
    projects: readonly string[],
    signal: AbortSignal,
  ) {
    const unknown = projects.filter((p) => !this.workspaces.has(target + '\0' + p));
    if (!unknown.length) return;
    try {
      for (const [project, directory] of await cursorWorkspaces(target, unknown, this.ssh, signal))
        this.workspaces.set(target + '\0' + project, directory);
    } catch (error) {
      if (signal.aborted) throw error;
    }
  }

  /**
   * A changed size means the log grew; the conversion reads only the appended part. A failure
   * is kept only while the size is unchanged, so an unchanged broken log is not retried.
   */
  private stale(entry: SessionEntry): boolean {
    // Earlier versions also kept failures of the computer here; those are worth another try.
    if (entry.error) return environmentFailure(entry.error, this.options.workDirectory);
    return entry.conversion?.sizeBytes !== entry.sizeBytes;
  }

  private merge(
    format: AgentFormat,
    trace: DiscoveredTrace,
    origin: SessionEntry['origin'],
    remote?: RemoteSource,
  ) {
    const path = fileURLToPath(trace.source.uri);
    const id = sessionId(format, path);
    const old = this.entries.get(id);
    const entry: SessionEntry = {
      id,
      format,
      path,
      origin: old?.origin ?? origin,
      ...(remote ? { remote } : {}),
      analyses: old?.analyses ?? [],
      ...(old?.follow ? { follow: true } : {}),
      ...(old?.conversion ? { conversion: old.conversion } : {}),
      ...(old?.error && old.sizeBytes === trace.sizeBytes ? { error: old.error } : {}),
      ...(trace.title ? { title: trace.title } : {}),
      ...(trace.request ? { request: trace.request } : {}),
      ...(trace.directory ? { directory: trace.directory } : {}),
      ...(trace.startedAt ? { startedAt: trace.startedAt } : {}),
      ...(trace.updatedAt ? { updatedAt: trace.updatedAt } : {}),
      ...(trace.sizeBytes !== undefined ? { sizeBytes: trace.sizeBytes } : {}),
      ...(trace.parentSession ? { parentSession: trace.parentSession } : {}),
    };
    this.entries.set(id, entry);
    return entry;
  }

  /** Converts a log once no clean-up is running, and holds off clean-ups meanwhile. */
  private async converted(entry: SessionEntry, signal: AbortSignal): Promise<Conversion> {
    while (this.cleaning) await this.cleaning.catch(() => {});
    const run = convertTrajectory(entry.format, entry.path, this.options.workDirectory, signal);
    this.converting.add(run);
    try {
      return await run;
    } finally {
      this.converting.delete(run);
    }
  }

  /** The sessions whose logs were last written before `before`, in milliseconds. */
  olderThan(before: number): SessionEntry[] {
    return this.list().filter((entry) => Date.parse(entry.updatedAt ?? '') < before);
  }

  /**
   * Frees the space of the sessions `olderThan(before)`. `cache` removes their conversions,
   * which are made again when a session is opened or its log grows; the list keeps their
   * summaries. `mirrors` removes the copies of SSH hosts' logs, with the child-agent logs in
   * the folders named after them, and takes those sessions off the list. `dryRun` only
   * measures. Refused while a scan runs.
   */
  async cleanUp(request: {
    readonly before: number;
    readonly cache: boolean;
    readonly mirrors: boolean;
    readonly dryRun?: boolean;
  }): Promise<LibraryCleanUp> {
    if (request.dryRun) return this.clean(request, true);
    if (this.job) throw new HostError('Wait for the scan to finish before cleaning up.', 409);
    if (this.cleaning) throw new HostError('A clean-up is already running.', 409);
    const run = Promise.allSettled([...this.converting]).then(() => this.clean(request, false));
    this.cleaning = run;
    try {
      return await run;
    } finally {
      this.cleaning = undefined;
    }
  }

  private async clean(
    request: { readonly before: number; readonly cache: boolean; readonly mirrors: boolean },
    dryRun: boolean,
  ): Promise<LibraryCleanUp> {
    const old = this.olderThan(request.before);
    let mirrorBytes = 0;
    const dropped = new Map<string, SessionEntry>();
    if (request.mirrors) {
      const folders: string[] = [];
      for (const entry of old) {
        if (!entry.remote) continue;
        const mirror = this.mirror(entry.remote.target);
        if (!entry.path.startsWith(mirror + sep)) continue;
        const folder = entry.path.replace(/\.jsonl$/i, '');
        for (const path of [entry.path, ...(folder === entry.path ? [] : [folder])]) {
          mirrorBytes += await diskSize(path);
          if (!dryRun) await rm(path, { recursive: true, force: true });
        }
        dropped.set(entry.id, entry);
        if (folder !== entry.path) folders.push(folder + sep);
      }
      // Child-agent sessions whose logs were in a removed folder go with it.
      for (const entry of this.entries.values())
        if (folders.some((folder) => entry.path.startsWith(folder))) dropped.set(entry.id, entry);
    }
    const uncached = new Map(request.cache ? old.map((e) => [e.id, e]) : []);
    for (const [id, entry] of dropped) uncached.set(id, entry);
    let cacheBytes = 0;
    if (request.cache || dropped.size) {
      const freed = await removeConversions(
        [...uncached.values()],
        this.options.workDirectory,
        dryRun,
      );
      if (request.cache) cacheBytes = freed;
      else mirrorBytes += freed;
    }
    if (!dryRun) {
      if (this.opened && uncached.has(this.opened.id)) this.opened = undefined;
      for (const id of dropped.keys()) this.entries.delete(id);
      if (dropped.size) {
        await this.save();
        this.options.onChange('sessions');
      }
    }
    return { sessions: old.length, cacheBytes, mirrors: dropped.size, mirrorBytes };
  }

  private async convert(
    entry: SessionEntry,
    signal: AbortSignal,
  ): Promise<{ readonly entry: SessionEntry; readonly conversion?: Conversion }> {
    let result: Pick<SessionEntry, 'conversion' | 'error' | 'sizeBytes'>;
    let conversion: Conversion | undefined;
    try {
      // Measure first: bytes appended during the read are picked up by the next conversion.
      const size = (await stat(entry.path)).size;
      conversion = await this.converted(entry, signal);
      result = { sizeBytes: size, conversion: summarize(conversion, size) };
    } catch (error) {
      if (signal.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      // Not this log's fault: report it once for the whole scan instead of keeping it here.
      if (environmentFailure(message, this.options.workDirectory))
        throw new Error(
          `TraceMetis cannot write or clean up its own files: ${message}. If an AI agent started TraceMetis, start it from your own terminal instead.`,
          { cause: error },
        );
      result = { error: message };
    }
    // A scan may have refreshed the metadata meanwhile; keep it and replace the result.
    const merged: SessionEntry = {
      ...without(this.entries.get(entry.id) ?? entry, 'error'),
      ...result,
    };
    this.entries.set(entry.id, merged);
    return { entry: merged, ...(conversion ? { conversion } : {}) };
  }

  /**
   * Adds one log without scanning anything else; the format is detected when omitted. A log on
   * the SSH host `target` is copied first, with the child-agent logs beside it.
   */
  async import(file: string, format?: AgentFormat, target?: string): Promise<SessionEntry> {
    if (!target) return this.add(resolve(expandHome(file)), format);
    await this.checkTarget(target);
    const signal = this.abort.signal;
    const log = await statRemote(target, file, this.ssh, signal);
    const mirror = this.mirror(target);
    await mirrorFiles(target, [log.file, ...log.related], mirror, this.ssh, signal);
    const project = cursorProject(log.file.path);
    if (project) await this.resolveWorkspaces(target, [project], signal);
    return this.add(mirrorPath(mirror, log.file.path), format, { target, path: log.file.path });
  }

  private async add(path: string, format?: AgentFormat, remote?: RemoteSource) {
    let info;
    try {
      info = await stat(path);
    } catch {
      throw new HostError('No such file: ' + path, 404);
    }
    if (!info.isFile()) throw new HostError('Not a file: ' + path);
    const signal = this.abort.signal;
    let detected: { format: AgentFormat; head: TraceHead } | undefined;
    for (const candidate of format ? [format] : formats) {
      const head = await heads[candidate](path, signal);
      if (head) {
        detected = { format: candidate, head };
        break;
      }
    }
    if (!detected)
      throw new HostError(
        format
          ? `This file is not a ${AGENT_NAMES[format]} session log.`
          : `The file is not a ${Object.values(AGENT_NAMES)
              .join(', ')
              .replace(/, ([^,]+)$/, ' or $1')} session log.`,
      );
    const { head } = detected;
    const trace: DiscoveredTrace = {
      source: { uri: pathToFileURL(path).href, locator: 'file' },
      ...(head.title ? { title: head.title } : {}),
      ...(head.request ? { request: head.request } : {}),
      ...(head.startedAt ? { startedAt: head.startedAt } : {}),
      ...(head.directory ? { directory: head.directory } : {}),
      ...(head.parentSession ? { parentSession: head.parentSession } : {}),
      updatedAt: info.mtime.toISOString(),
      sizeBytes: info.size,
    };
    const entry = this.merge(
      detected.format,
      remote && detected.format === 'cursor'
        ? await this.cursorDetails(remote.target, trace, remote.path)
        : trace,
      'import',
      remote,
    );
    this.options.onChange('sessions');
    const converted = (await this.convert(entry, signal)).entry;
    await this.save();
    this.options.onChange('sessions');
    return converted;
  }

  /** Converts a session again when its log has grown. */
  async refresh(id: string): Promise<SessionEntry> {
    const entry = this.entries.get(id);
    if (!entry) throw new HostError('Unknown session ' + id, 404);
    const size = (await stat(entry.path).catch(() => undefined))?.size;
    if (size === undefined) return entry;
    if (entry.conversion && entry.conversion.sizeBytes === size) return entry;
    const converted = (await this.convert({ ...entry, sizeBytes: size }, this.abort.signal)).entry;
    if (this.abort.signal.aborted) return converted;
    await this.save();
    this.options.onChange('sessions');
    return converted;
  }

  /**
   * The actions and events a session's log converts to, for reading it before any analysis. A
   * log that has grown is converted again first. The last session read stays in memory, so
   * opening its actions one by one does not read the store again.
   */
  async trajectory(id: string): Promise<SessionTrajectory> {
    let entry = this.entries.get(id);
    if (!entry) throw new HostError('Unknown session ' + id, 404);
    const size = (await stat(entry.path).catch(() => undefined))?.size;
    if (size === undefined) throw new HostError('The session log is gone: ' + entry.path, 404);
    const kept = this.opened;
    if (kept?.id === id && kept.sizeBytes === size)
      return { entry, actions: kept.actions, events: kept.events };
    const signal = this.abort.signal;
    let conversion: Conversion | undefined;
    if (entry.conversion?.sizeBytes === size && !entry.error)
      conversion = await this.converted(entry, signal);
    else {
      ({ entry, conversion } = await this.convert({ ...entry, sizeBytes: size }, signal));
      await this.save();
      this.options.onChange('sessions');
    }
    if (!conversion) throw new HostError(entry.error ?? 'The session could not be converted', 409);
    const actions = conversion.sessions.flatMap((s) => s.actions);
    const events = conversion.sessions.flatMap((s) => s.events);
    this.opened = { id, sizeBytes: size, actions, events };
    return { entry, actions, events };
  }

  async setFollow(id: string, follow: boolean): Promise<SessionEntry> {
    const entry = this.entries.get(id);
    if (!entry) throw new HostError('Unknown session ' + id, 404);
    const next: SessionEntry = follow ? { ...entry, follow: true } : without(entry, 'follow');
    this.entries.set(id, next);
    await this.save();
    this.options.onChange('sessions');
    return next;
  }

  async linkAnalysis(id: string, analysis: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry || entry.analyses.includes(analysis)) return;
    this.entries.set(id, { ...entry, analyses: [analysis, ...entry.analyses] });
    await this.save();
    this.options.onChange('sessions');
  }

  async unlinkAnalysis(id: string, analysis: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry?.analyses.includes(analysis)) return;
    this.entries.set(id, { ...entry, analyses: entry.analyses.filter((a) => a !== analysis) });
    await this.save();
    this.options.onChange('sessions');
  }
}

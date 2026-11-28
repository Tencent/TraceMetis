import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  AGENT_NAMES,
  scanBusy,
  type AgentFormat,
  type ScanProgress,
  type ServiceState,
  type SessionEntry,
} from '@tracemetis/web';
import { analysisPaths, writeAnalysisPage } from './analysis-files.js';
import { concurrencyOf, readConfig, scanOf } from './config.js';
import type { CliOutput } from './index.js';
import { SessionLibrary } from './library.js';
import { readService, type ServiceFile } from './service.js';
import { FORMAT_USAGE, defaultWorkDirectory } from './trajectory.js';

const sessionsUsage = `Usage: tracemetis sessions list [--json] [--work-dir <directory>]
       tracemetis sessions scan [--ssh <host>] [--work-dir <directory>]
       tracemetis sessions import <file.jsonl> [--ssh <host>] [--format ${FORMAT_USAGE}] [--work-dir <directory>]
       tracemetis sessions follow|unfollow <session-id> [--work-dir <directory>]

scan finds the Claude Code, Codex, Cursor, WorkBuddy, Antigravity and Pi sessions on this computer
and converts them into TraceMetis events and actions under the work directory; nothing is uploaded.
import converts one log only. With --ssh, they read a host of your SSH configuration instead: its
logs are copied to the work directory and converted here, and a later scan of the host copies only
what was appended. A running "tracemetis web" does the work, so its web app shows the result.
follow makes the service continue a session's latest complete analysis by itself when the log
gains new actions; unfollow stops that.
`;

async function call<T>(service: ServiceFile, method: string, path: string, body?: unknown) {
  const response = await fetch(new URL('api/' + path, service.url), {
    method,
    headers: {
      authorization: `Bearer ${service.token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = (await response.json()) as T & { error?: { message?: string } };
  if (!response.ok) throw new Error(value.error?.message ?? `HTTP ${response.status}`);
  return value as T;
}

const scanLine = (p: ScanProgress) =>
  p.state === 'copying'
    ? p.copy
      ? `Copying from ${p.target}… ${p.copy.files} of ${p.copy.total} logs`
      : `Listing the sessions on ${p.target}…`
    : p.state === 'discovering'
      ? `Looking for sessions… ${p.found} found`
      : `Converting ${p.converted + p.failed} of ${p.pending}${p.failed ? ` (${p.failed} failed)` : ''}`;

function table(entries: readonly SessionEntry[]): string {
  const rows = entries.map((e) => [
    e.id,
    AGENT_NAMES[e.format],
    e.updatedAt?.slice(0, 16).replace('T', ' ') ?? '',
    e.error ? 'error' : String(e.conversion?.actions ?? '–'),
    e.follow ? 'yes' : '',
    (e.title ?? e.path).replace(/\s+/g, ' ').slice(0, 70),
  ]);
  const header = ['ID', 'Agent', 'Updated', 'Actions', 'Follow', 'Title'];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  return [header, ...rows]
    .map((row) =>
      row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join('  '),
    )
    .join('\n');
}

export async function runSessions(args: readonly string[], output: CliOutput): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        json: { type: 'boolean' },
        format: { type: 'string' },
        ssh: { type: 'string' },
        'work-dir': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch {
    output.stderr(sessionsUsage);
    return 2;
  }
  const v = parsed.values;
  const [command, file, ...extra] = parsed.positionals;
  if (v.help) {
    output.stdout(sessionsUsage);
    return 0;
  }
  if (
    !['list', 'scan', 'import', 'follow', 'unfollow'].includes(command ?? '') ||
    extra.length ||
    ['import', 'follow', 'unfollow'].includes(command!) !== !!file ||
    (v.format !== undefined && (command !== 'import' || !(v.format in AGENT_NAMES))) ||
    (v.ssh !== undefined && (!v.ssh || (command !== 'scan' && command !== 'import'))) ||
    (v.json && command !== 'list')
  ) {
    output.stderr(sessionsUsage);
    return 2;
  }
  const format = v.format as AgentFormat | undefined;
  const workDirectory = v['work-dir'] ? resolve(v['work-dir']) : defaultWorkDirectory();
  const service = await readService(workDirectory);
  let library: SessionLibrary | undefined;
  try {
    if (!service)
      library = await SessionLibrary.open({
        workDirectory,
        concurrency: async () => concurrencyOf(await readConfig()).scan,
        scope: async () => scanOf(await readConfig()),
        onChange: () => {},
      });
    if (command === 'list') {
      const entries = service
        ? await call<SessionEntry[]>(service, 'GET', 'sessions')
        : library!.visible();
      if (v.json) output.stdout(JSON.stringify(entries, null, 2) + '\n');
      else if (!entries.length)
        output.stdout('No sessions yet. Run "tracemetis sessions scan" or import a log.\n');
      else output.stdout(table(entries) + '\n');
      return 0;
    }
    if (command === 'import') {
      const entry = service
        ? await call<SessionEntry>(service, 'POST', 'sessions/import', {
            path: v.ssh ? file! : resolve(file!),
            ...(format ? { format } : {}),
            ...(v.ssh ? { target: v.ssh } : {}),
          })
        : await library!.import(file!, format, v.ssh);
      if (entry.error) throw new Error(entry.error);
      output.stdout(
        `Imported ${AGENT_NAMES[entry.format]} session ${entry.id}: ${entry.conversion?.actions ?? 0} actions.\n`,
      );
      return 0;
    }
    if (command === 'follow' || command === 'unfollow') {
      const follow = command === 'follow';
      const entry = service
        ? await call<SessionEntry>(
            service,
            'POST',
            `sessions/${encodeURIComponent(file!)}/follow`,
            { follow },
          )
        : await library!.setFollow(file!, follow);
      output.stdout(
        `${follow ? 'Following' : 'No longer following'} ${entry.title ?? entry.id}` +
          (follow && !service ? '; it continues while "tracemetis web" runs' : '') +
          '.\n',
      );
      return 0;
    }
    // Running the command is the user's consent; the web app will not ask again.
    let progress: ScanProgress;
    if (service) {
      const state = await call<ServiceState>(service, 'GET', 'state');
      if (!state.consent.granted) await call(service, 'POST', 'consent', { granted: true });
      progress = await call<ScanProgress>(
        service,
        'POST',
        'sessions/scan',
        v.ssh ? { target: v.ssh } : {},
      );
      while (scanBusy(progress)) {
        output.stderr('\r' + scanLine(progress) + '   ');
        await new Promise((r) => setTimeout(r, 500));
        progress = (await call<ServiceState>(service, 'GET', 'state')).scan;
      }
    } else {
      if (!library!.consent.granted) await library!.setConsent(true);
      progress = await library!.scanAndWait(
        (p) => output.stderr('\r' + scanLine(p) + '   '),
        v.ssh,
      );
    }
    output.stderr('\n');
    if (progress.state !== 'done')
      throw new Error(progress.error ?? 'The scan was ' + progress.state);
    output.stdout(
      `Found ${progress.found} sessions; converted ${progress.converted}` +
        (progress.failed ? `, ${progress.failed} failed` : '') +
        '. Converted copies are in ' +
        workDirectory +
        '.\n',
    );
    return 0;
  } catch (error) {
    output.stderr('TraceMetis: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  } finally {
    await library?.close();
  }
}

const exportUsage = `Usage: tracemetis export <analysis-directory> [--out <page.html>] [--title <title>]

Writes one self-contained HTML page with the goal tree, its detail cards and a timeline that
replays how the tree was built. The page opens from disk and loads nothing from the network.
An unfinished analysis exports the tree committed so far. --out defaults to session.html in
the analysis directory.
`;

export async function runExport(args: readonly string[], output: CliOutput): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        out: { type: 'string' },
        title: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch {
    output.stderr(exportUsage);
    return 2;
  }
  const v = parsed.values;
  if (v.help) {
    output.stdout(exportUsage);
    return 0;
  }
  const [directory] = parsed.positionals;
  if (parsed.positionals.length !== 1 || !directory || v.out === '' || v.title === '') {
    output.stderr(exportUsage);
    return 2;
  }
  try {
    const source = resolve(directory);
    const out = resolve(v.out ?? analysisPaths(source).page);
    await mkdir(dirname(out), { recursive: true });
    const { theme } = await readConfig().catch(() => ({ theme: undefined }));
    await writeAnalysisPage(source, out, v.title ? { title: v.title } : {}, theme);
    output.stdout(out + '\n');
    return 0;
  } catch (error) {
    output.stderr('TraceMetis: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  }
}

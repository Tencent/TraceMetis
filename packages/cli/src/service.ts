import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { startWebServer, type AnalysisSummary } from '@tracemetis/web';
import type { AnalysisStart } from './analysis.js';
import { defaultConfigPath } from './config.js';
import { defaultHealthProbes } from './health.js';
import type { CliOutput } from './index.js';
import { readService, removeService, writeService } from './service-file.js';
import { defaultWorkDirectory } from './trajectory.js';
import { Workbench, analysisId } from './workbench.js';

export { readService, removeService, writeService, type ServiceFile } from './service-file.js';

const tokenPath = (workDirectory: string) => join(workDirectory, 'web-token');
const TOKEN = /^[A-Za-z0-9_-]{32,256}$/;

/**
 * The web app's access token, kept in `<work>/web-token` (owner only) so open pages stay signed
 * in when the service restarts. A new one replaces it when `rotate` is set or the file is
 * missing or damaged; pages holding the old one must open the printed address again.
 */
export function webToken(workDirectory: string, rotate = false): Promise<string> {
  return savedToken(tokenPath(workDirectory), rotate);
}

/** An access token kept in the file `path` (owner only), new when rotated, missing or damaged. */
export async function savedToken(path: string, rotate = false): Promise<string> {
  if (!rotate) {
    const saved = (await readFile(path, 'utf8').catch(() => '')).trim();
    if (TOKEN.test(saved)) {
      await chmod(path, 0o600);
      return saved;
    }
  }
  const token = randomBytes(24).toString('base64url');
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, token + '\n', { mode: 0o600 });
  await rename(temporary, path);
  return token;
}

export function openBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
  try {
    const child = spawn(command, [url], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Printing the address is enough without a desktop opener.
  }
}

const webUsage = `Usage: tracemetis web [--port 8765] [--host 127.0.0.1] [--open] [--rotate-token] [--work-dir <directory>]

Starts the local TraceMetis web app and prints its address. The app lists your agent sessions,
runs analyses and shows each goal tree as it is built. Everything stays on this computer, unless
Settings send analyses to an analysis service ("tracemetis serve"). Press Ctrl+C to stop;
running analyses keep their progress and can be resumed.

The address carries an access token saved in <work-dir>/web-token, so it keeps working across
restarts. --rotate-token replaces the token; pages opened with the old address must open the
new one.
`;

export async function runWeb(
  args: readonly string[],
  output: CliOutput,
  version: string,
  stop: AbortSignal = new AbortController().signal,
): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        port: { type: 'string' },
        host: { type: 'string' },
        open: { type: 'boolean' },
        'rotate-token': { type: 'boolean' },
        'work-dir': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch {
    output.stderr(webUsage);
    return 2;
  }
  const v = parsed.values;
  if (v.help) {
    output.stdout(webUsage);
    return 0;
  }
  const port = v.port === undefined ? 8765 : Number(v.port);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535 || v.host === '') {
    output.stderr(webUsage);
    return 2;
  }
  const workDirectory = v['work-dir'] ? resolve(v['work-dir']) : defaultWorkDirectory();
  const running = await readService(workDirectory);
  if (running && v['rotate-token']) {
    output.stderr(
      `TraceMetis is already running (process ${running.pid}). Stop it before rotating the access token.\n`,
    );
    return 1;
  }
  if (running) {
    output.stderr(
      `TraceMetis is already running (process ${running.pid}). Open ${running.url}?token=${running.token}\n`,
    );
    return 1;
  }
  const workbench = await Workbench.open({
    workDirectory,
    configPath: defaultConfigPath(),
    version,
    mode: 'service',
    health: defaultHealthProbes,
  });
  let server;
  try {
    server = await startWebServer(workbench, {
      port,
      fallback: v.port === undefined,
      ...(v.host ? { host: v.host } : {}),
      token: await webToken(workDirectory, v['rotate-token'] === true),
    });
  } catch (error) {
    await workbench.close();
    output.stderr('TraceMetis: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  }
  await writeService(workDirectory, {
    pid: process.pid,
    url: server.url,
    port: server.port,
    token: server.token,
    startedAt: new Date().toISOString(),
  });
  output.stdout(
    `TraceMetis is running.\n\n  Open ${server.loginUrl}\n\n` +
      (v.host && !['127.0.0.1', 'localhost', '::1'].includes(v.host)
        ? `Listening on ${v.host}: anyone with this address can use the service.\n`
        : 'The address works on this computer only, and nothing is uploaded.\n') +
      (v['rotate-token']
        ? 'The access token is new; pages opened with the old address must open this one.\n'
        : 'The address keeps working after restarts; "tracemetis web --rotate-token" replaces it.\n') +
      'Press Ctrl+C to stop.\n',
  );
  if (v.open) openBrowser(server.loginUrl);
  await new Promise<void>((done) => {
    const finish = () => {
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      stop.removeEventListener('abort', finish);
      done();
    };
    process.on('SIGINT', finish);
    process.on('SIGTERM', finish);
    if (stop.aborted) finish();
    else stop.addEventListener('abort', finish);
  });
  output.stderr('Stopping TraceMetis…\n');
  await server.close();
  await workbench.close();
  await removeService(workDirectory);
  output.stderr('Stopped.\n');
  return 0;
}

/** Registers a command-line analysis with the work directory so the service lists it. */
async function register(workDirectory: string, start: AnalysisStart): Promise<string> {
  const id = analysisId(start.directory);
  const registry = join(workDirectory, 'analyses', 'registry');
  await mkdir(registry, { recursive: true, mode: 0o700 });
  const path = join(registry, id + '.json');
  const existing = await readFile(path, 'utf8').catch(() => undefined);
  if (!existing) {
    const temporary = path + '.' + randomUUID() + '.tmp';
    await writeFile(
      temporary,
      JSON.stringify(
        {
          id,
          directory: start.directory,
          mode: start.mode,
          format: start.format,
          source: start.source,
          createdAt: new Date().toISOString(),
          origin: 'command',
        },
        null,
        2,
      ) + '\n',
    );
    await rename(temporary, path);
  }
  return id;
}

/**
 * Shows a command-line analysis in the browser: in the running service when there is one,
 * otherwise in a temporary viewer that lives as long as the command.
 */
export async function announceAnalysis(
  start: AnalysisStart,
  output: CliOutput,
  options: { readonly workDirectory: string; readonly version: string },
): Promise<(() => Promise<void>) | undefined> {
  const id = await register(options.workDirectory, start).catch(() => analysisId(start.directory));
  if (!start.serve) return undefined;
  const service = await readService(options.workDirectory);
  if (service) {
    try {
      const response = await fetch(new URL('api/analyses/attach', service.url), {
        method: 'POST',
        headers: { authorization: `Bearer ${service.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ directory: start.directory }),
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) {
        const summary = (await response.json()) as AnalysisSummary;
        output.stderr(
          `Watch the tree being built: ${service.url}?token=${service.token}#/analysis/${summary.id}\n`,
        );
        return undefined;
      }
    } catch {
      // The service is not answering; fall back to a viewer of our own.
    }
  }
  const workbench = await Workbench.open({
    workDirectory: options.workDirectory,
    configPath: defaultConfigPath(),
    version: options.version,
    mode: 'viewer',
  });
  try {
    await workbench.attach(start.directory);
    const token = await webToken(options.workDirectory).catch(() => undefined);
    const server = await startWebServer(workbench, {
      ...(start.port !== undefined ? { port: start.port } : {}),
      fallback: true,
      ...(token ? { token } : {}),
    });
    output.stderr(
      `Watch the tree being built: ${server.loginUrl}#/analysis/${id}\n` +
        'This viewer closes when the analysis ends; run "tracemetis web" to keep one open.\n',
    );
    return async () => {
      await workbench.flush();
      // Let open pages receive the final state before the connection closes.
      await new Promise((r) => setTimeout(r, 400));
      await server.close();
      await workbench.close();
    };
  } catch (error) {
    await workbench.close();
    output.stderr(
      'Cannot start the viewer: ' + (error instanceof Error ? error.message : String(error)) + '\n',
    );
    return undefined;
  }
}

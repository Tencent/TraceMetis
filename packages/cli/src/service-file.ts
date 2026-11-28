import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { alive } from './analysis-files.js';

/** `<work>/service.json`: how commands find the running service. Readable by the owner only. */
export interface ServiceFile {
  readonly pid: number;
  readonly url: string;
  readonly port: number;
  readonly token: string;
  readonly startedAt: string;
}

const servicePath = (workDirectory: string) => join(workDirectory, 'service.json');

export async function readService(workDirectory: string): Promise<ServiceFile | undefined> {
  try {
    const info = JSON.parse(await readFile(servicePath(workDirectory), 'utf8')) as ServiceFile;
    return typeof info.url === 'string' && typeof info.token === 'string' && alive(info.pid)
      ? info
      : undefined;
  } catch {
    return undefined;
  }
}

export async function writeService(workDirectory: string, info: ServiceFile) {
  await mkdir(workDirectory, { recursive: true, mode: 0o700 });
  const path = servicePath(workDirectory);
  const temporary = path + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(info, null, 2) + '\n', { mode: 0o600 });
  await rename(temporary, path);
}

export async function removeService(workDirectory: string) {
  try {
    const info = JSON.parse(await readFile(servicePath(workDirectory), 'utf8')) as ServiceFile;
    if (info.pid === process.pid) await unlink(servicePath(workDirectory));
  } catch {
    // Already gone, or another service has replaced it.
  }
}

/** The analysis service's own directory under a work directory. */
export const analysisServiceDirectory = (workDirectory: string) =>
  join(workDirectory, 'analysis-service');

/** The analysis service of this work directory when it runs, for clients on this computer. */
export const localService = (workDirectory: string) =>
  readService(analysisServiceDirectory(workDirectory));

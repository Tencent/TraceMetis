import { open, type FileHandle } from 'node:fs/promises';
import { createHash, type Hash } from 'node:crypto';
import { basename, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  languageOf,
  type SessionStageContext,
  type TraceBatch,
  type TraceEvent,
  type TraceSource,
} from '@tracemetis/core';
import { object, record, string, type JsonObject } from './json.js';
import type { MessageLanguage } from './locales.gen.js';

export interface ReadState {
  sourceDirectory?: string;
  session?: string;
  turn?: string;
  claudeTurns?: Record<string, string>;
  /** Last time a format that stamps only some records reported; later records inherit it. */
  time?: string;
  /** Language for synthesized tool labels; defaults to zh when no SessionStageContext is given. */
  language?: MessageLanguage;
  /** What a format's decoder keeps between reads; the cursor stores it as is. */
  custom?: JsonObject;
}

export function recordSourceDirectory(state: ReadState, value: unknown): void {
  if (!state.sourceDirectory && typeof value === 'string' && isAbsolute(value))
    state.sourceDirectory = value;
}

export interface RecordLocation {
  readonly offset: number;
  readonly filename: string;
}

export interface Observation extends Pick<
  TraceEvent,
  'kind' | 'text' | 'payload' | 'toolCallId' | 'timestamp'
> {
  /** Native ID scoped to this agent, or a byte position when the format omits it. */
  readonly key: string;
  readonly agent?: string;
}

/** A cursor no longer fits its file: the part already read was rewritten. */
export class TraceRewrittenError extends Error {
  constructor() {
    super('Previously read trace bytes changed; expected an append-only input');
    this.name = 'TraceRewrittenError';
  }
}

export type Decode = (row: JsonObject, state: ReadState, location: RecordLocation) => Observation[];

interface Line {
  start: number;
  end: number;
  bytes: Buffer;
  terminated: boolean;
}

async function* lines(
  file: FileHandle,
  start: number,
  end: number,
  signal: AbortSignal,
): AsyncIterable<Line> {
  let lineStart = start;
  let pieces: Buffer[] = [];
  for (let pos = start; pos < end;) {
    signal.throwIfAborted();
    const buffer = Buffer.allocUnsafe(Math.min(65536, end - pos));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, pos);
    if (!bytesRead) throw new Error('Trace file was truncated during the read');
    const chunk = buffer.subarray(0, bytesRead);
    let from = 0;
    for (let lf = chunk.indexOf(10); lf >= 0; lf = chunk.indexOf(10, from)) {
      const part = chunk.subarray(from, lf);
      const next = pos + lf + 1;
      yield {
        start: lineStart,
        end: next,
        bytes: pieces.length ? Buffer.concat([...pieces, part]) : part,
        terminated: true,
      };
      pieces = [];
      from = lf + 1;
      lineStart = next;
    }
    if (from < bytesRead) pieces.push(chunk.subarray(from));
    pos += bytesRead;
  }
  if (pieces.length)
    yield { start: lineStart, end, bytes: Buffer.concat(pieces), terminated: false };
}

/**
 * Whether a cursor's input names this format and path. Older cursors also carry the file's device
 * and inode; those are ignored, so a log replaced by a rename (as sync tools write it) resumes
 * when the bytes already read are unchanged, which the prefix hash checks.
 */
function sameInput(saved: unknown, input: string): boolean {
  if (typeof saved !== 'string') return false;
  if (saved === input) return true;
  try {
    const value: unknown = JSON.parse(saved);
    const [format, uri] = JSON.parse(input) as [string, string];
    return Array.isArray(value) && value.length === 4 && value[0] === format && value[1] === uri;
  } catch {
    return false;
  }
}

function resume(
  cursor: string | undefined,
  input: string,
  size: number,
): { offset: number; state: ReadState; hash?: string } {
  if (cursor === undefined) return { offset: 0, state: {} };
  const c: unknown = JSON.parse(cursor);
  if (
    !object(c) ||
    c.v !== 2 ||
    typeof c.hash !== 'string' ||
    !sameInput(c.input, input) ||
    typeof c.offset !== 'number' ||
    !Number.isSafeInteger(c.offset) ||
    c.offset < 0 ||
    !object(c.state) ||
    (c.state.session !== undefined && !string(c.state.session)) ||
    (c.state.turn !== undefined && !string(c.state.turn)) ||
    (c.state.time !== undefined && !string(c.state.time)) ||
    (c.state.claudeTurns !== undefined &&
      (!object(c.state.claudeTurns) || !Object.values(c.state.claudeTurns).every(string))) ||
    (c.state.custom !== undefined && !object(c.state.custom))
  ) {
    throw new Error('Invalid cursor for this trace file');
  }
  if (c.offset > size) throw new TraceRewrittenError();
  const state: ReadState = {};
  recordSourceDirectory(state, c.state.sourceDirectory);
  if (typeof c.state.session === 'string') state.session = c.state.session;
  if (typeof c.state.turn === 'string') state.turn = c.state.turn;
  if (typeof c.state.time === 'string') state.time = c.state.time;
  if (object(c.state.claudeTurns))
    state.claudeTurns = Object.fromEntries(
      Object.entries(c.state.claudeTurns).map(([k, v]) => [k, String(v)]),
    );
  if (object(c.state.custom)) state.custom = c.state.custom;
  return { offset: c.offset, state, hash: c.hash };
}

async function hashPrefix(file: FileHandle, end: number, signal: AbortSignal) {
  const hash = createHash('sha256');
  let blankTail: { offset: number; hash: Hash } | undefined = { offset: 0, hash: hash.copy() };
  for (let offset = 0; offset < end;) {
    signal.throwIfAborted();
    const buffer = Buffer.allocUnsafe(Math.min(65536, end - offset));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    if (!bytesRead) throw new Error('Trace file was truncated during the read');
    const bytes = buffer.subarray(0, bytesRead);
    const lf = bytes.lastIndexOf(10);
    const tail = bytes.subarray(lf + 1);
    // Only space, tab and CR can precede a JSON object on the same line.
    const blank =
      (lf >= 0 || blankTail !== undefined) &&
      tail.every((byte) => byte === 32 || byte === 9 || byte === 13);
    if (lf >= 0 && blank) {
      hash.update(bytes.subarray(0, lf + 1));
      blankTail = { offset: offset + lf + 1, hash: hash.copy() };
      hash.update(tail);
    } else {
      if (!blank) blankTail = undefined;
      hash.update(bytes);
    }
    offset += bytesRead;
  }
  return { hash, blankTail };
}

export function jsonlSource(format: string, decode: Decode): TraceSource {
  return {
    async *read(source, context, cursor) {
      const { signal } = context;
      signal.throwIfAborted();
      const path = source.uri.startsWith('file:') ? fileURLToPath(source.uri) : source.uri;
      const uri = pathToFileURL(path).href;
      const filename = basename(path);
      const file = await open(path, 'r');
      let finalBatch: TraceBatch;
      try {
        const stat = await file.stat({ bigint: true });
        if (!stat.isFile()) throw new Error('Expected a regular JSONL file');
        const end = Number(stat.size);
        const input = JSON.stringify([format, uri]);
        const { offset: savedOffset, state, hash: savedHash } = resume(cursor, input, end);
        const locale = (context as Partial<SessionStageContext>).locale;
        state.language = locale ? languageOf(locale) : 'en';
        const prefix = await hashPrefix(file, savedOffset, signal);
        if (savedHash && prefix.hash.copy().digest('hex') !== savedHash)
          throw new TraceRewrittenError();
        // Older cursors could consume the blank start of a line before it became a record.
        const { offset, hash } = prefix.blankTail ?? { offset: savedOffset, hash: prefix.hash };
        let consumed = offset;
        const checkpoint = () =>
          JSON.stringify({
            v: 2,
            hash: hash.copy().digest('hex'),
            input,
            offset: consumed,
            state: {
              session: state.session,
              turn: state.turn,
              claudeTurns: state.claudeTurns,
              sourceDirectory: state.sourceDirectory,
              time: state.time,
              custom: state.custom,
            },
          });
        let events: TraceEvent[] = [];
        let blankTail = false;
        const batch = (complete: boolean): TraceBatch => ({
          events,
          complete,
          cursor: checkpoint(),
          inputHash: hash.copy().digest('hex'),
          pendingRecord: complete && consumed < end && !blankTail,
          ...(state.sourceDirectory ? { sourceDirectory: state.sourceDirectory } : {}),
        });
        const utf8 = new TextDecoder('utf-8', { fatal: true });
        for await (const line of lines(file, offset, end, signal)) {
          signal.throwIfAborted();
          let text: string;
          try {
            text = utf8.decode(line.bytes).trimEnd();
          } catch {
            if (!line.terminated) break;
            throw new Error(`Invalid UTF-8 at ${uri}, byte ${line.start}`);
          }
          if (!text && !line.terminated) {
            blankTail = true;
            break;
          }
          if (text) {
            let value: unknown;
            try {
              value = JSON.parse(text);
            } catch {
              if (!line.terminated) break;
              throw new Error(`Invalid JSON at ${uri}, byte ${line.start}`);
            }
            try {
              const row = record(value);
              const observations = decode(row, state, { offset: line.start, filename });
              const cr = line.bytes.at(-1) === 13 ? 1 : 0;
              const locator = `bytes:${line.start}-${line.start + line.bytes.length - cr}`;
              for (const { key, agent = 'main', timestamp, ...observation } of observations) {
                if (!state.session) throw new Error('Missing native session ID');
                const sessionId = format + ':' + encodeURIComponent(state.session);
                const time = timestamp ?? string(row.timestamp);
                events.push({
                  ...observation,
                  schemaVersion: '0.1',
                  sessionId,
                  agentId: agent,
                  id: [sessionId, encodeURIComponent(agent), key].join('/'),
                  source: { uri, locator },
                  ...(state.turn ? { turnId: state.turn } : {}),
                  ...(time ? { timestamp: time } : {}),
                });
              }
            } catch (error) {
              throw new Error(
                `${uri}, byte ${line.start}: ${error instanceof Error ? error.message : 'Invalid trace record'}`,
                { cause: error },
              );
            }
          }
          consumed = line.end;
          hash.update(line.bytes);
          if (line.terminated) hash.update('\n');
          if (events.length >= 128) {
            yield batch(false);
            events = [];
          }
        }
        signal.throwIfAborted();
        finalBatch = batch(true);
      } finally {
        await file.close();
      }
      signal.throwIfAborted();
      yield finalBatch;
    },
  };
}

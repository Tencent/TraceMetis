import { openStream } from './streams.js';

/** `status` is 0 when the service did not answer at all. */
export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * How the page reaches the service: `offline` when nothing answers (stopped, or the network is
 * gone); `unauthorized` when it answers but no longer accepts this page's access token, as after
 * `tracemetis web --rotate-token`.
 */
export type Connection = 'open' | 'offline' | 'unauthorized';

export const OFFLINE_MESSAGE = 'The TraceMetis service is not reachable';

const deniedListeners = new Set<() => void>();

/** Calls `listener` whenever the service turns down this page's access token. */
export function onUnauthorized(listener: () => void): () => void {
  deniedListeners.add(listener);
  return () => deniedListeners.delete(listener);
}

const denied = () => {
  for (const listener of deniedListeners) listener();
};

/** Requests sent and not yet answered, so a page rebuilt out of sight can tell it has loaded. */
let pending = 0;
const idleWaiters = new Set<() => void>();

/** Resolves once no request is waiting for its answer. */
export function requestsIdle(): Promise<void> {
  if (!pending) return Promise.resolve();
  return new Promise((resolve) => idleWaiters.add(resolve));
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  pending++;
  try {
    return await send<T>(method, path, body);
  } finally {
    if (!--pending) {
      for (const resolve of idleWaiters) resolve();
      idleWaiters.clear();
    }
  }
}

async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError(OFFLINE_MESSAGE, 0);
  }
  const text = await response.text();
  let value: unknown;
  try {
    value = text ? JSON.parse(text) : undefined;
  } catch {
    value = undefined;
  }
  if (!response.ok) {
    if (response.status === 401) denied();
    const message =
      (value as { error?: { message?: string } } | undefined)?.error?.message ??
      `${response.status} ${response.statusText}`;
    throw new ApiError(message, response.status);
  }
  return value as T;
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body: unknown = {}) => request<T>('POST', path, body),
  put: <T>(path: string, body: unknown) => request<T>('PUT', path, body),
  delete: <T>(path: string) => request<T>('DELETE', path),
};

async function reach(): Promise<Connection> {
  try {
    const response = await fetch('/api/state', { credentials: 'same-origin', cache: 'no-store' });
    return response.status === 401 ? 'unauthorized' : 'open';
  } catch {
    return 'offline';
  }
}

/** Asks the service whether it answers and still accepts this page. */
export async function probe(): Promise<Connection> {
  const connection = await reach();
  if (connection === 'unauthorized') denied();
  return connection;
}

/**
 * Server-sent events with reconnection, on a connection the pages of this browser share when
 * they can. Returns a function that stops listening.
 */
export function listen<T>(
  path: string,
  onMessage: (message: T) => void,
  onConnection?: (connection: Connection) => void,
): () => void {
  return openStream(
    path,
    {
      text: (text) => {
        try {
          onMessage(JSON.parse(text) as T);
        } catch (error) {
          console.error(error);
        }
      },
      connection: (connection) => {
        if (connection === 'unauthorized') denied();
        onConnection?.(connection);
      },
    },
    reach,
  );
}

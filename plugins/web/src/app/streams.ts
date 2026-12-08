import type { Connection } from './api.js';

/** Messages from a page to the stream worker; listener ids are the page's own. */
export type ToStreams =
  | { readonly type: 'listen'; readonly id: number; readonly path: string }
  | { readonly type: 'close'; readonly id: number }
  | { readonly type: 'alive' }
  | { readonly type: 'bye' };

/**
 * Messages from the stream worker. `gone` asks a page the worker dropped to listen again;
 * `unsupported` says the worker cannot open event streams, so the page opens its own.
 */
export type FromStreams =
  | { readonly type: 'message'; readonly id: number; readonly text: string }
  | { readonly type: 'connection'; readonly id: number; readonly connection: Connection }
  | { readonly type: 'gone' }
  | { readonly type: 'unsupported' };

/** The worker script's address; the build adds its digest, so a new build starts a new worker. */
declare const STREAMS_WORKER: string;

export interface StreamHandlers {
  readonly text: (text: string) => void;
  readonly connection: (connection: Connection) => void;
}

type Probe = () => Promise<Connection>;

/** Server-sent events on a connection of this page's own, reconnecting after failures. */
function direct(path: string, handlers: StreamHandlers, probe: Probe): () => void {
  let source: EventSource | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const open = () => {
    source = new EventSource(path);
    source.onopen = () => handlers.connection('open');
    source.onmessage = (event: MessageEvent<string>) => handlers.text(event.data);
    source.onerror = () => {
      // The browser retries on its own after a network error; an HTTP error closes the stream
      // and says nothing of its status, so ask the service what went wrong.
      if (source?.readyState !== EventSource.CLOSED) {
        handlers.connection('offline');
        return;
      }
      source.close();
      if (closed) return;
      void probe().then((connection) => {
        if (closed) return;
        handlers.connection(connection);
        timer = setTimeout(open, connection === 'unauthorized' ? 5000 : 3000);
      });
    };
  };
  open();
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    source?.close();
  };
}

const ALIVE_MS = 30_000;

/**
 * The page's side of the stream worker, which holds one connection per stream for every page
 * of the service in this browser. Until the worker turns out to be unusable, then on their own.
 */
class SharedStreams {
  private readonly port: MessagePort;
  private readonly probe: Probe;
  private next = 1;
  private readonly listeners = new Map<number, { path: string; handlers: StreamHandlers }>();
  private readonly own = new Map<number, () => void>();
  private broken = false;

  constructor(worker: SharedWorker, probe: Probe) {
    this.probe = probe;
    this.port = worker.port;
    this.port.onmessage = (event: MessageEvent<FromStreams>) => this.receive(event.data);
    worker.onerror = () => this.fallBack();
    setInterval(() => this.post({ type: 'alive' }), ALIVE_MS);
    // A page in the back-forward cache or frozen in the background is not listening.
    const leave = () => this.post({ type: 'bye' });
    const rejoin = () => this.rejoin();
    addEventListener('pagehide', leave);
    addEventListener('pageshow', (event) => {
      if (event.persisted) rejoin();
    });
    document.addEventListener('freeze', leave);
    document.addEventListener('resume', rejoin);
  }

  listen(path: string, handlers: StreamHandlers): () => void {
    const id = this.next++;
    this.listeners.set(id, { path, handlers });
    if (this.broken) this.own.set(id, direct(path, handlers, this.probe));
    else this.post({ type: 'listen', id, path });
    return () => {
      this.listeners.delete(id);
      const stop = this.own.get(id);
      this.own.delete(id);
      if (stop) stop();
      else this.post({ type: 'close', id });
    };
  }

  private post(message: ToStreams) {
    if (!this.broken) this.port.postMessage(message);
  }

  private receive(message: FromStreams) {
    if (message.type === 'gone') return this.rejoin();
    if (message.type === 'unsupported') return this.fallBack();
    const listener = this.listeners.get(message.id);
    if (!listener) return;
    if (message.type === 'message') listener.handlers.text(message.text);
    else listener.handlers.connection(message.connection);
  }

  private rejoin() {
    for (const [id, { path }] of this.listeners) this.post({ type: 'listen', id, path });
  }

  private fallBack() {
    if (this.broken) return;
    this.broken = true;
    for (const [id, { path, handlers }] of this.listeners)
      this.own.set(id, direct(path, handlers, this.probe));
  }
}

let shared: SharedStreams | null | undefined;

/** Listens to the server-sent events at `path`; returns a function that stops listening. */
export function openStream(path: string, handlers: StreamHandlers, probe: Probe): () => void {
  if (shared === undefined) {
    try {
      shared =
        typeof SharedWorker === 'function'
          ? new SharedStreams(new SharedWorker(STREAMS_WORKER, { name: 'tracemetis' }), probe)
          : null;
    } catch {
      shared = null;
    }
  }
  return shared ? shared.listen(path, handlers) : direct(path, handlers, probe);
}

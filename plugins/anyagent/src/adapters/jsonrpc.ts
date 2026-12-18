import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import { AnyAgentError, errorMessage, object } from '../core/errors.js';

/** Small JSONL JSON-RPC transport. Requests must never block the receive loop. */
export class JsonRpcProcess {
  private process: ChildProcessWithoutNullStreams;
  private pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }
  >();
  private nextId = 1;
  private emitter = new EventEmitter();
  private closed = false;
  private exiting?: Error;
  private stderr = '';
  private ended: Promise<void>;
  onRequest?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  constructor(command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) {
    this.process = spawn(command, args, { cwd, env, stdio: 'pipe' });
    this.process.stderr.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-8000);
    });
    const lines = createInterface({ input: this.process.stdout });
    lines.on('line', (line) => {
      try {
        this.receive(object(JSON.parse(line)));
      } catch (error) {
        this.fail(
          new AnyAgentError('PROTOCOL_ERROR', `Invalid JSON-RPC message: ${errorMessage(error)}`),
        );
      }
    });
    this.process.on('error', (error) => this.fail(error));
    this.process.stdin.on('error', (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      // The child can exit before reading a write; `close` reports the exit code and stderr.
      if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED') return;
      this.fail(error);
    });
    this.ended = new Promise((resolve) =>
      this.process.once('close', (code, signal) => {
        lines.close();
        this.fail(
          new AnyAgentError(
            'BACKEND_EXITED',
            `Backend exited (${code ?? signal}). ${this.stderr.trim()}`,
          ),
        );
        resolve();
      }),
    );
    // No unhandled EventEmitter "error" events: fatal is an ordinary notification.
  }
  private fail(error: Error): void {
    if (this.exiting) return;
    this.exiting = error;
    for (const value of this.pending.values()) {
      clearTimeout(value.timer);
      value.reject(error);
    }
    this.pending.clear();
    if (!this.closed) this.emitter.emit('fatal', error);
  }
  private send(message: unknown): void {
    if (this.exiting || this.closed) throw this.exiting ?? new Error('Transport is closed.');
    this.process.stdin.write(JSON.stringify(message) + '\n');
  }
  private receive(message: Record<string, unknown>): void {
    if (typeof message.method === 'string') {
      const params = object(message.params);
      if ('id' in message) {
        const operation = this.onRequest
          ? this.onRequest(message.method, params)
          : Promise.reject(new Error(`Unsupported server request: ${message.method}`));
        void operation
          .then(
            (result) => this.send({ id: message.id, result }),
            (error) =>
              this.send({
                id: message.id,
                error: { code: -32603, message: errorMessage(error) },
              }),
          )
          .catch(() => {});
      } else this.emitter.emit('notification', message.method, params);
      return;
    }
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if (message.error)
      pending.reject(
        new AnyAgentError(
          'BACKEND_RPC_ERROR',
          String(object(message.error).message ?? 'Backend RPC error.'),
        ),
      );
    else pending.resolve(message.result);
  }
  request(method: string, params: unknown, timeoutMs = 60_000): Promise<unknown> {
    if (this.exiting) return Promise.reject(this.exiting);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AnyAgentError('RPC_TIMEOUT', `${method} timed out.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  notify(method: string, params: unknown = {}): void {
    this.send({ method, params });
  }
  onNotification(listener: (method: string, params: Record<string, unknown>) => void): () => void {
    this.emitter.on('notification', listener);
    return () => this.emitter.off('notification', listener);
  }
  onFatal(listener: (error: Error) => void): () => void {
    this.emitter.on('fatal', listener);
    if (this.exiting) queueMicrotask(() => listener(this.exiting!));
    return () => this.emitter.off('fatal', listener);
  }
  async close(): Promise<void> {
    this.closed = true;
    this.process.stdin.end();
    const timer = setTimeout(() => this.process.kill('SIGKILL'), 1500);
    try {
      await this.ended;
    } finally {
      clearTimeout(timer);
    }
  }
}

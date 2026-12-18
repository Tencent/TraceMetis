import { spawn, type ChildProcess } from 'node:child_process';
import { access, constants, mkdir, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import type {
  AdapterContext,
  AgentAdapter,
  AgentDefinition,
  ModelChoice,
  SessionOptions,
  Usage,
} from '../core/types.js';
import { AnyAgentError, abortable, object, string } from '../core/errors.js';
import { checkOptions } from './shared.js';

const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const EMBEDDED_EFFORT = /-(none|low|medium|high|xhigh|max)$/i;

/** `agy` on the PATH, else where its installer puts it. */
async function locate(): Promise<string> {
  const executable = (path: string) =>
    access(path, constants.X_OK).then(
      () => true,
      () => false,
    );
  if (process.platform === 'win32') return 'agy';
  for (const directory of (process.env.PATH ?? '').split(delimiter))
    if (directory && (await executable(join(directory, 'agy')))) return join(directory, 'agy');
  const installed = join(homedir(), '.local', 'bin', 'agy');
  return (await executable(installed)) ? installed : 'agy';
}

const missing = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === 'ENOENT'
    ? new AnyAgentError(
        'SDK_UNAVAILABLE',
        'Install the Antigravity CLI (agy): curl -fsSL https://antigravity.google/cli/install.sh | bash',
      )
    : error;

/** The name of the workspace agent that carries a definition's instructions. */
export const antigravityAgentName = (name: string) =>
  'tracemetis-' +
  (name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'agent');

/**
 * Antigravity CLI (`agy`) in headless mode, one process per turn. The definition runs as a
 * workspace agent with no tools, which replaces Antigravity's own instructions; a turn that
 * still reaches for a tool fails. A session continues its conversation by ID. Antigravity
 * serves its models through its own sign-in, so model services are not supported. Its model
 * names carry their reasoning effort, so `effort` is passed only when set, for a model named
 * without one.
 */
export class AntigravityAdapter implements AgentAdapter {
  readonly id = 'antigravity';
  readonly capabilities = {
    outputLimit: 'result' as const,
    resume: true,
    cancellation: true,
    textStreaming: true,
  };
  constructor(
    private options: {
      command?: string;
      /** Arguments before the adapter's own, such as a script for `command` to run. */
      args?: string[];
      env?: NodeJS.ProcessEnv;
      effort?: string;
    } = {},
  ) {
    if (options.effort !== undefined && !EFFORTS.includes(options.effort))
      throw new AnyAgentError('INVALID_OPTION', 'Unsupported Antigravity reasoning effort.');
  }
  validate(_agent: AgentDefinition, options: SessionOptions): void {
    checkOptions(options.options ?? {}, []);
  }
  private async start(args: string[], cwd: string): Promise<ChildProcess> {
    const command = this.options.command ?? (await locate());
    const child = spawn(command, [...(this.options.args ?? []), ...args], {
      cwd,
      env: this.options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', (error) => reject(missing(error)));
    });
    child.on('error', () => {});
    // Diagnostics stay private: errors that matter reach the result event.
    child.stderr!.resume();
    return child;
  }
  /** The models of the signed-in account, as `agy models` lists them; no turn starts. */
  async listModels(signal: AbortSignal): Promise<ModelChoice[]> {
    signal.throwIfAborted();
    const child = await this.start(['models'], tmpdir());
    child.stdin!.end();
    const stop = () => child.kill();
    signal.addEventListener('abort', stop, { once: true });
    try {
      let text = '';
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (chunk: string) => (text += chunk));
      const code = await abortable(
        new Promise<number | null>((resolve) => child.once('close', resolve)),
        signal,
      );
      if (code !== 0)
        throw new AnyAgentError(
          'BACKEND_FAILED',
          `agy models exited with code ${String(code)}; run agy to sign in.`,
        );
      const seen = new Set<string>();
      const models: ModelChoice[] = [];
      for (const line of text.split('\n')) {
        const [id, name] = line.split('\t').map((s) => s.trim());
        if (!id || name === undefined || seen.has(id)) continue;
        seen.add(id);
        const embedded = EMBEDDED_EFFORT.test(id);
        models.push({
          id,
          ...(name && name !== id ? { name } : {}),
          ...(embedded ? { effortEmbedded: true, supportedEfforts: [] } : {}),
        });
      }
      return models;
    } finally {
      signal.removeEventListener('abort', stop);
      child.kill();
    }
  }
  async run(
    context: AdapterContext,
  ): Promise<{ output: string; usage?: Usage | undefined; reportedModel?: string | undefined }> {
    context.signal.throwIfAborted();
    const agent = antigravityAgentName(context.agent.name);
    const folder = join(context.workspace, '.agents', 'agents', agent);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(
      join(folder, 'agent.md'),
      `---\nname: ${agent}\ndescription: Text-only TraceMetis agent.\ntools: []\nsubagent: false\n---\n` +
        context.agent.instructions +
        '\n',
      { mode: 0o600 },
    );
    const conversation = string(context.state.conversationId);
    const effort = this.options.effort;
    const child = await this.start(
      [
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--agent',
        agent,
        '--disable-slash-commands',
        ...(context.model === undefined ? [] : ['--model', context.model]),
        ...(effort ? ['--effort', effort] : []),
        ...(conversation ? ['--conversation', conversation] : []),
      ],
      context.workspace,
    );
    let failure: Error | undefined;
    const fail = (error: Error) => {
      failure ??= error;
      child.kill();
    };
    const cancel = () => child.kill();
    context.signal.addEventListener('abort', cancel, { once: true });
    const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
    try {
      child.stdin!.on('error', () => {});
      child.stdin!.end(
        JSON.stringify({ event: 'user', message: { content: context.prompt } }) + '\n',
      );
      let output = '';
      let reportedModel: string | undefined;
      let result: Record<string, unknown> | undefined;
      // Usage of each step of this turn; the result counts every turn of the conversation.
      const usage = { inputTokens: 0, outputTokens: 0, steps: 0, valid: true };
      for await (const line of createInterface({ input: child.stdout! })) {
        if (failure) break;
        if (!line.trimStart().startsWith('{')) continue;
        let event: Record<string, unknown>;
        try {
          event = object(JSON.parse(line));
        } catch {
          fail(new AnyAgentError('PROTOCOL_ERROR', 'Antigravity sent an invalid stream event.'));
          break;
        }
        if (event.event === 'init') {
          const init = object(event.init);
          if (init.agent !== agent) {
            fail(
              new AnyAgentError(
                'UNEXPECTED_CONTEXT',
                `Antigravity did not load the workspace agent ${agent}.`,
              ),
            );
            break;
          }
          const id = string(event.conversation_id);
          if (id && id !== conversation) context.setState({ conversationId: id });
          reportedModel = string(init.model) || undefined;
        } else if (event.event === 'step_update') {
          const step = object(event.step_update);
          if (step.step_type === 'tool') {
            fail(
              new AnyAgentError(
                'UNEXPECTED_TOOLS',
                'Antigravity requested a tool in a text-only session.',
              ),
            );
            break;
          }
          const delta = string(step.text_delta);
          if (step.step_type === 'agent_response' && delta) {
            output += delta;
            context.emit({ type: 'message.delta', text: delta });
          }
          if (step.state === 'DONE' && step.usage !== undefined) {
            const counted = tokens(step.usage);
            usage.steps++;
            usage.valid &&= !!counted;
            usage.inputTokens += counted?.inputTokens ?? 0;
            usage.outputTokens += counted?.outputTokens ?? 0;
          }
        } else if (event.event === 'result') result = object(event.result);
      }
      const code = await closed;
      context.signal.throwIfAborted();
      if (failure) throw failure;
      if (!result)
        throw new AnyAgentError(
          'INCOMPLETE_RESPONSE',
          `Antigravity exited with code ${String(code)} before the turn completed.`,
        );
      if (result.status !== 'SUCCESS')
        throw new AnyAgentError(
          'BACKEND_FAILED',
          string(result.error) || `Antigravity turn ended with ${String(result.status)}.`,
        );
      output = typeof result.response === 'string' ? result.response : output;
      context.emit({ type: 'message.completed', text: output });
      const turn: Usage | undefined = usage.steps
        ? usage.valid
          ? {
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              totalTokens: usage.inputTokens + usage.outputTokens,
            }
          : undefined
        : // Only a conversation's first turn has the result's totals to itself.
          result.num_turns === 1
          ? tokens(result.usage)
          : undefined;
      if (turn) context.emit({ type: 'usage.updated', usage: turn });
      return { output, usage: turn, reportedModel };
    } finally {
      context.signal.removeEventListener('abort', cancel);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  }
}

/** Antigravity counts cached prompt tokens apart from the others; thinking is part of output. */
function tokens(value: unknown): Usage | undefined {
  const {
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: cached = 0,
  } = object(value);
  const whole = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
  if (!whole(input) || !whole(output) || !whole(cached)) return undefined;
  return {
    inputTokens: input + cached,
    outputTokens: output,
    totalTokens: input + cached + output,
  };
}

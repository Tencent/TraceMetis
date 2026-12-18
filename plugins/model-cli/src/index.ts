import { spawn } from 'node:child_process';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  Effort,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  RunContext,
} from '@tracemetis/core';

export interface CliModelCall {
  readonly client: 'claude' | 'codex';
  readonly requestedModel?: string | undefined;
  /** Claude reports this identity; Codex uses the requested model (not a backend attestation). */
  readonly reportedModel?: string | undefined;
  readonly response: ModelResponse;
  readonly elapsedMs: number;
  readonly rawOutput: string;
}
export interface CliModelOptions {
  readonly stateDirectory?: string;
  readonly client: 'claude' | 'codex';
  readonly executable?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  /** Replaces the effort of every request. */
  readonly effort?: Effort;
  /** Called only after a successful process and response decode. Must not save credentials. */
  /** Persist stdout before decoding or enforcing limits, including rejected responses. */
  readonly onRawOutput?: (raw: string, request: ModelRequest) => Promise<void>;
  readonly onCall?: (call: CliModelCall, request: ModelRequest) => Promise<void>;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid model CLI response');
  return value as Record<string, unknown>;
}
function tokens(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('Model CLI omitted valid token usage');
  return value;
}
/** Public for recorded-response tests; rejects tool execution and incomplete/error turns. */
export function decodeCliResponse(
  client: 'claude' | 'codex',
  raw: string,
  requestedModel?: string,
): ModelResponse {
  if (client === 'claude') {
    const result = object(JSON.parse(raw));
    if (
      result.is_error !== false ||
      result.subtype !== 'success' ||
      typeof result.result !== 'string'
    )
      throw new Error('Claude model call did not complete successfully');
    const usage = object(result.usage);
    const models = Object.keys(object(result.modelUsage));
    if (models.length !== 1) throw new Error('Claude response must identify exactly one model');
    return {
      content: result.result,
      model: models[0]!,
      inputTokens:
        tokens(usage.input_tokens) +
        tokens(usage.cache_read_input_tokens) +
        tokens(usage.cache_creation_input_tokens),
      outputTokens: tokens(usage.output_tokens),
    };
  }
  let content: string | undefined;
  let usage: Record<string, unknown> | undefined;
  let completed = false;
  for (const line of raw.split('\n').filter((s) => s.trim())) {
    const event = object(JSON.parse(line));
    if (event.type === 'error' || event.type === 'turn.failed')
      throw new Error('Codex model call failed');
    if (event.item) {
      const item = object(event.item);
      if (item.type !== 'agent_message' && item.type !== 'reasoning')
        throw new Error(`Unexpected tool activity in isolated Codex call: ${String(item.type)}`);
      if (
        event.type === 'item.completed' &&
        item.type === 'agent_message' &&
        typeof item.text === 'string'
      )
        content = item.text;
    }
    if (event.type === 'turn.completed') {
      completed = true;
      usage = object(event.usage);
    }
  }
  if (!completed || content === undefined || !usage)
    throw new Error('Incomplete Codex model response');
  return {
    content,
    model: requestedModel,
    inputTokens: tokens(usage.input_tokens),
    outputTokens: tokens(usage.output_tokens),
  };
}

const CLAUDE_CLI_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const CODEX_CLI_EFFORTS = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

function cliEffort(client: 'claude' | 'codex', effort: Effort | undefined): string | undefined {
  if (!effort) return undefined;
  if (client === 'claude') return CLAUDE_CLI_EFFORTS.has(effort) ? effort : undefined;
  const mapped = effort === 'off' ? 'none' : effort;
  return CODEX_CLI_EFFORTS.has(mapped) ? mapped : undefined;
}

/** Every call starts a fresh process in an empty directory, without filesystem/model tools. */
export class CliModelProvider implements ModelProvider {
  constructor(private readonly options: CliModelOptions) {}
  async generate(request: ModelRequest, context: RunContext): Promise<ModelResponse> {
    context.signal.throwIfAborted();
    if (
      (request.model !== undefined && !request.model.trim()) ||
      !Number.isSafeInteger(request.maxOutputTokens) ||
      request.maxOutputTokens < 1
    )
      throw new Error('Invalid model request');
    const root = resolve(
      this.options.stateDirectory ?? join(homedir(), '.tracemetis'),
      'agents',
      this.options.client,
    );
    const workspaces = join(root, 'cli-workspaces');
    await mkdir(workspaces, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(join(workspaces, 'call-'));
    const started = Date.now();
    const { client } = this.options;
    const effort = cliEffort(client, this.options.effort ?? request.effort);
    const system = request.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const user = request.messages
      .filter((m) => m.role !== 'system')
      .map((m) => `${m.role}:\n${m.content}`)
      .join('\n\n');
    const args =
      client === 'claude'
        ? [
            '-p',
            '--output-format',
            'json',
            ...(request.model === undefined ? [] : ['--model', request.model]),
            ...(effort ? ['--effort', effort] : []),
            '--tools',
            '',
            '--strict-mcp-config',
            '--mcp-config',
            '{"mcpServers":{}}',
            '--disable-slash-commands',
            '--setting-sources',
            'user',
            '--system-prompt',
            system,
          ]
        : [
            'exec',
            '--skip-git-repo-check',
            '--sandbox',
            'read-only',
            '-c',
            'features.shell_tool=false',
            '-c',
            'features.multi_agent=false',
            '-c',
            'web_search="disabled"',
            '-c',
            'project_doc_max_bytes=0',
            ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
            ...(request.model === undefined ? [] : ['--model', request.model]),
            '--json',
            '-',
          ];
    const prompt = client === 'claude' ? user : `${system}\n\n${user}`;
    const raw = await new Promise<string>((resolve, reject) => {
      const child = spawn(this.options.executable ?? client, args, {
        cwd: directory,
        stdio: ['pipe', 'pipe', 'pipe'],
        signal: context.signal,
        env: {
          ...process.env,
          ...(client === 'claude'
            ? {
                CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(request.maxOutputTokens),
              }
            : {}),
        },
      });
      let stdout = '';
      let bytes = 0;
      let failure: Error | undefined;
      const fail = (error: Error) => {
        failure = error;
        child.kill('SIGKILL');
      };
      const timer = setTimeout(
        () => fail(new Error('Model CLI timeout')),
        this.options.timeoutMs ?? 1_200_000,
      );
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > (this.options.maxResponseBytes ?? 16_000_000))
          fail(new Error('Model CLI response too large'));
        else stdout += chunk;
      });
      // Never surface stderr: provider diagnostics can contain authentication material.
      child.stderr.resume();
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(context.signal.aborted ? context.signal.reason : error);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (failure) reject(failure);
        else if (code !== 0)
          reject(new Error(`Model CLI exited ${String(code)} (${client}); diagnostics withheld`));
        else resolve(stdout);
      });
      child.stdin.on('error', (error) => fail(error));
      child.stdin.end(prompt);
    });
    await this.options.onRawOutput?.(raw, request);
    const response = decodeCliResponse(client, raw, request.model);
    await this.options.onCall?.(
      {
        client,
        requestedModel: request.model,
        reportedModel: response.model,
        response,
        elapsedMs: Date.now() - started,
        rawOutput: raw,
      },
      request,
    );
    if (response.outputTokens! > request.maxOutputTokens)
      throw new Error('Model CLI exceeded requested output token budget');
    return response;
  }
}

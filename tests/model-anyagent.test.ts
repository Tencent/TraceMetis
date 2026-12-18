import assert from 'node:assert/strict';
import {
  access,
  readdir,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AnyAgentModelProvider,
  effortForClient,
  parseServices,
  validateServiceBindings,
  type AgentCall,
  type AgentClient,
} from '@tracemetis/model-anyagent';
import {
  CodexAdapter,
  FileSessionStore,
  type AgentAdapter,
  type AdapterContext,
} from '@tracemetis/anyagent';
import type { ModelRequest, RunContext } from '@tracemetis/core';
import { claudeAdapter } from '../plugins/model-anyagent/dist/claude.js';
import { codebuddyAdapter } from '../plugins/model-anyagent/dist/codebuddy.js';
import type * as ClaudeSdkModule from '@anthropic-ai/claude-agent-sdk';
import { guardDeletions } from './delete-guard.ts';

async function storage(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tracemetis-agents-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // AnyAgent resolves workspaces; macOS keeps the temporary directory behind a symlink.
  return realpath(directory);
}

const ctx: RunContext = {
  runId: 'run',
  signal: new AbortController().signal,
  budget: { maxModelCalls: 4, maxInputTokens: 500, maxOutputTokens: 200, maxRepairRounds: 1 },
};
const request: ModelRequest = {
  model: 'alias',
  maxOutputTokens: 10,
  messages: [
    { role: 'system', content: 'Read text only.' },
    { role: 'user', content: 'label this action' },
  ],
};

test('Claude loads user settings and preserves native auth, with only explicit model/service overrides', async (t) => {
  type Sdk = Pick<typeof ClaudeSdkModule, 'query'>;
  const seen: Parameters<Sdk['query']>[0][] = [];
  const before = { ...process.env };
  const sdk: Sdk = {
    query(args) {
      seen.push(args);
      return (async function* () {
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: 'native-claude',
          result: '{}',
          modelUsage: { 'user-selected-model': {} },
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      })() as ReturnType<Sdk['query']>;
    },
  };
  for (const [model, service] of [
    [undefined, undefined],
    ['override', undefined],
    ['override', 'team'],
    [undefined, 'team'],
  ] as const) {
    const calls: AgentCall[] = [];
    const provider = new AnyAgentModelProvider({
      client: 'claude',
      role: 'labeler',
      stateDirectory: await storage(t),
      adapter: claudeAdapter(!service, async () => sdk),
      ...(service
        ? {
            service,
            services: {
              team: {
                type: 'anthropic-compatible',
                baseURL: 'https://gateway.invalid',
                model: 'service-default',
                apiKey: 'fixture-key',
              },
            },
          }
        : {}),
      onResult: async (call) => {
        calls.push(call);
      },
    });
    try {
      const response = await provider.generate({ ...request, model }, ctx);
      await provider.generate({ ...request, model }, ctx);
      const selected = model ?? (service ? 'service-default' : undefined);
      assert.equal(response.model, 'user-selected-model');
      assert.equal(calls[0]!.requestedModel, selected);
      assert.equal(calls[0]!.identitySource, 'sdk-reported');
      const options = seen.at(-1)!.options!;
      assert.equal(options.model, selected);
      assert.deepEqual(options.settingSources, service ? [] : ['user']);
      assert.equal(options.env?.CLAUDE_CONFIG_DIR, before.CLAUDE_CONFIG_DIR);
      assert.equal(
        options.env?.ANTHROPIC_API_KEY,
        service ? 'fixture-key' : before.ANTHROPIC_API_KEY,
      );
      assert.equal(
        options.env?.ANTHROPIC_BASE_URL,
        service ? 'https://gateway.invalid' : before.ANTHROPIC_BASE_URL,
      );
      assert.deepEqual(options.tools, []);
      assert.equal((options.settings as { disableAllHooks: boolean }).disableAllHooks, true);
      assert.equal(options.strictMcpConfig, true);
      assert.notEqual(options.cwd, process.cwd());
      assert.equal(options.effort, undefined, 'effort stays the user setting');
    } finally {
      await provider.close();
    }
  }
  assert.deepEqual({ ...process.env }, before);
});

test('each Claude turn applies the effort its request asks for', async (t) => {
  type Sdk = Pick<typeof ClaudeSdkModule, 'query'>;
  const efforts: unknown[] = [];
  const sdk: Sdk = {
    query(args) {
      efforts.push(args.options?.effort);
      return (async function* () {
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: 'native-claude',
          result: '{}',
          modelUsage: { m: {} },
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      })() as ReturnType<Sdk['query']>;
    },
  };
  const provider = new AnyAgentModelProvider({
    client: 'claude',
    role: 'namer',
    stateDirectory: await storage(t),
    adapter: (effort) => claudeAdapter(true, async () => sdk, effort),
  });
  const conversation = await provider.openConversation(ctx);
  try {
    await conversation.generate({ ...request, effort: 'low' }, ctx);
    await conversation.generate(
      {
        ...request,
        effort: 'medium',
        messages: [
          ...request.messages,
          { role: 'assistant', content: '{}' },
          { role: 'user', content: 'fix it' },
        ],
      },
      ctx,
    );
  } finally {
    await conversation.close();
  }
  assert.deepEqual(efforts, ['low', 'medium']);
});

test('CodeBuddy keeps the user login, runs text-only sessions and applies each turn its effort', async (t) => {
  type Options = Record<string, unknown> & { env?: Record<string, string | undefined> };
  const opened: { resume?: string; options: Options }[] = [];
  const before = { ...process.env };
  const session = (options: Options, resume?: string) => {
    opened.push({ ...(resume ? { resume } : {}), options });
    return {
      send: async () => {},
      close: () => {},
      async *stream() {
        yield {
          type: 'assistant',
          session_id: 'native-codebuddy',
          parent_tool_use_id: null,
          message: { model: 'served-model', content: [{ type: 'text', text: '{}' }] },
        };
        yield {
          type: 'result',
          subtype: 'success',
          session_id: 'native-codebuddy',
          is_error: false,
          result: '{}',
          usage: { input_tokens: 2 * opened.length, output_tokens: 2 * opened.length },
          _meta: {
            'codebuddy.ai/turnUsage': {
              scope: 'turn',
              total: { usage: { input_tokens: 2, output_tokens: 2 } },
            },
          },
        };
      },
    };
  };
  const sdk = {
    unstable_v2_createSession: (options: Options) => session(options),
    unstable_v2_resumeSession: (id: string, options: Options) => session(options, id),
  };
  const services = {
    team: {
      type: 'openai-compatible' as const,
      baseURL: 'https://gateway.invalid/v1',
      model: 'service-default',
      apiKey: 'fixture-key',
    },
  };
  for (const service of [undefined, 'team'] as const) {
    opened.length = 0;
    const calls: AgentCall[] = [];
    const prompts: string[] = [];
    const provider = new AnyAgentModelProvider({
      client: 'codebuddy',
      role: 'labeler',
      stateDirectory: await storage(t),
      adapter: (effort) => codebuddyAdapter(async () => sdk, effort),
      ...(service ? { service, services } : {}),
      onStart: async (_request, prompt) => {
        prompts.push(prompt);
      },
      onResult: async (call) => {
        calls.push(call);
      },
    });
    try {
      const response = await provider.generate({ ...request, effort: 'low' }, ctx);
      await provider.generate(
        {
          ...request,
          effort: 'high',
          messages: [
            ...request.messages,
            { role: 'assistant', content: '{}' },
            { role: 'user', content: 'fix it' },
          ],
        },
        ctx,
      );
      assert.equal(response.model, 'served-model');
      assert.equal(response.outputTokens, 2, 'usage covers the turn, not the session');
      assert.deepEqual(
        calls.map((c) => [c.identitySource, c.nativeSessionId, c.continued]),
        [
          ['sdk-reported', 'native-codebuddy', false],
          ['sdk-reported', 'native-codebuddy', true],
        ],
      );
      assert.ok(!prompts[0]!.includes('<system>'), 'the system prompt reaches CodeBuddy');
      assert.equal(prompts[1], 'fix it');
      assert.deepEqual(
        opened.map((o) => [o.resume, o.options.effort]),
        [
          [undefined, 'low'],
          ['native-codebuddy', 'high'],
        ],
      );
      const { options } = opened[0]!;
      assert.equal(options.systemPrompt, 'Read text only.');
      assert.deepEqual(options.tools, []);
      assert.deepEqual(options.mcpServers, {});
      assert.deepEqual(options.settingSources, []);
      assert.equal(options.model, 'alias');
      assert.equal(options.env?.CODEBUDDY_CONFIG_DIR, before.CODEBUDDY_CONFIG_DIR);
      assert.equal(options.env?.CODEBUDDY_CODE_MAX_OUTPUT_TOKENS, '10');
      assert.equal(options.env?.CODEBUDDY_API_KEY, service ? 'fixture-key' : undefined);
      assert.equal(
        options.env?.CODEBUDDY_BASE_URL,
        service ? 'https://gateway.invalid/v1' : undefined,
      );
    } finally {
      await provider.close();
    }
  }
  assert.deepEqual({ ...process.env }, before);
  assert.throws(
    () =>
      validateServiceBindings({ team: { ...services.team, type: 'anthropic-compatible' } }, [
        { client: 'codebuddy', service: 'team' },
      ]),
    /not compatible with codebuddy/,
  );
});

test('unspecified models remain absent, survive resume, and are never invented in call metadata', async (t) => {
  const calls: AgentCall[] = [],
    seen: AdapterContext[] = [];
  const options = {
    stateDirectory: await storage(t),
    client: 'codex' as const,
    role: 'labeler' as const,
    adapter: adapter(async (c) => {
      seen.push(c);
      return { output: '{}', usage: { inputTokens: 1, outputTokens: 1 } };
    }),
    onResult: async (call: AgentCall) => {
      calls.push(call);
    },
  };
  const first = new AnyAgentModelProvider(options);
  const response = await first.generate({ ...request, model: undefined }, ctx);
  await first.close();
  assert.equal(response.model, undefined);
  assert.equal(calls[0]!.requestedModel, undefined);
  assert.equal(calls[0]!.identitySource, 'backend-default');
  const second = new AnyAgentModelProvider({ ...options, resumeSessionId: calls[0]!.sessionId });
  await second.generate({ ...request, model: undefined }, ctx);
  await second.close();
  assert.equal(seen[1]!.sessionId, seen[0]!.sessionId);
  assert.equal(seen[1]!.model, undefined);
  const changed = new AnyAgentModelProvider({ ...options, resumeSessionId: calls[0]!.sessionId });
  await assert.rejects(changed.generate(request, ctx), /same backend, model and service/);
});

test('Codex App Server keeps the user login, omits global instructions and disables configured MCP servers', async (t) => {
  const directory = await storage(t),
    before = { ...process.env };
  const userHome = join(directory, 'user-codex-home');
  await mkdir(userHome, { recursive: true });
  await writeFile(join(userHome, 'notes.txt'), 'leave this');
  await writeFile(join(userHome, 'AGENTS.md'), 'user rules');
  await writeFile(join(userHome, 'AGENTS.override.md'), 'override rules');
  await writeFile(join(userHome, 'auth.json'), '{"token":"keep"}');
  await writeFile(
    join(userHome, 'config.toml'),
    [
      'model = "user-default"',
      'mcp_servers.inline.command = "node"',
      '',
      '[mcp_servers.magpie-artifacts]',
      'command = "magpie"',
      '',
      '[mcp_servers."tools.extra"]',
      'url = "http://127.0.0.1/mcp"',
      '',
      '[mcp_servers.node_repl.env]',
      'CODEX_HOME = "nested"',
      '',
      '[features]',
      'shell_tool = true',
    ].join('\n'),
  );
  await writeFile(
    join(directory, 'codex'),
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFile, readFile, readdir, readlink, unlink, writeFile } from 'node:fs/promises';
const send = x => process.stdout.write(JSON.stringify(x)+'\\n');
let linkedAuth;
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.id === undefined) continue;
  const home = process.env.CODEX_HOME;
  const entries = await readdir(home);
  if (linkedAuth === undefined) linkedAuth = await readlink(home + '/auth.json');
  const config = await readFile(home + '/config.toml', 'utf8');
  if (m.method === 'initialize') {
    await unlink(home + '/auth.json');
    await writeFile(home + '/auth.json', '{"token":"refreshed"}');
  }
  await appendFile(new URL('./rpc.jsonl', import.meta.url), JSON.stringify({ method: m.method, params: m.params, home, entries, auth: linkedAuth, config, args: process.argv.slice(2) })+'\\n');
  const result = m.method === 'thread/start' || m.method === 'thread/resume' ? {thread: {id:'fixture-thread'}, model:'user-codex', instructionSources:[]} : m.method === 'mcpServerStatus/list' ? {data:[]} : {};
  send({id:m.id, result});
  if (m.method === 'turn/start') {
    send({method:'item/completed', params:{threadId:'fixture-thread', item:{type:'agentMessage',text:'{}'}}});
    send({method:'thread/tokenUsage/updated', params:{threadId:'fixture-thread',tokenUsage:{last:{inputTokens:1,outputTokens:1}}}});
    send({method:'turn/completed', params:{threadId:'fixture-thread',turn:{status:'completed'}}});
  }
}
`,
    { mode: 0o755 },
  );
  process.env.PATH = directory + ':' + before.PATH;
  process.env.CODEX_HOME = userHome;
  process.env.HOME = directory;
  const provider = new AnyAgentModelProvider({
    client: 'codex',
    role: 'labeler',
    stateDirectory: directory,
  });
  try {
    const response = await provider.generate({ ...request, model: undefined }, ctx);
    assert.equal(response.model, 'user-codex');
    const rows = (await readFile(join(directory, 'rpc.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s));
    const start = rows.find((r) => r.method === 'thread/start');
    assert.equal(start.home, join(directory, '.tracemetis', 'agents', 'codex', 'home'));
    assert.equal(start.auth, join(userHome, 'auth.json'));
    assert.equal(await readFile(join(userHome, 'auth.json'), 'utf8'), '{"token":"refreshed"}');
    assert.deepEqual([...start.entries].sort(), ['auth.json', 'config.toml']);
    assert.equal(start.config.includes('mcp_servers'), false);
    assert.match(start.config, /model = "user-default"/);
    assert.match(start.config, /shell_tool = true/);
    assert.deepEqual(start.params.config.mcp_servers, {});
    assert.equal(start.params.model, undefined);
    assert.equal(start.params.modelProvider, undefined);
    assert.ok(!start.args.join(' ').includes('anyagent_external'));
    assert.ok(start.params.cwd.startsWith(join(directory, 'agents', 'codex', 'workspaces')));

    // The next run prepares the home again, after a token refresh replaced the link, without
    // removing anything: delete-guarded agent shells would refuse it.
    const guard = guardDeletions(directory);
    try {
      await provider.generate({ ...request, model: undefined }, ctx);
    } finally {
      guard.restore();
    }
    assert.deepEqual(guard.refused, []);
    const again = (await readFile(join(directory, 'rpc.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s))
      .filter((r) => r.method === 'thread/start' || r.method === 'thread/resume')
      .at(-1);
    assert.notEqual(again, start);
    assert.equal(again.auth, join(userHome, 'auth.json'));
    assert.deepEqual([...again.entries].sort(), ['auth.json', 'config.toml']);
    assert.match(again.config, /model = "user-default"/);
  } finally {
    await provider.close();
    for (const key of ['PATH', 'CODEX_HOME', 'HOME']) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  }
});

test('independent conversation handles retain their own three-turn history and close with the provider', async (t) => {
  const prompts: AdapterContext[] = [];
  const provider = new AnyAgentModelProvider({
    stateDirectory: await storage(t),
    client: 'codex',
    role: 'namer',
    adapter: adapter(async (c) => {
      prompts.push(c);
      return { output: '{}', usage: { inputTokens: 1, outputTokens: 1 } };
    }),
  });
  const a = await provider.openConversation(ctx),
    b = await provider.openConversation(ctx);
  const first = await a.generate(request, ctx),
    other = await b.generate(request, ctx);
  const next = {
    ...request,
    messages: [
      ...request.messages,
      { role: 'assistant' as const, content: '{}' },
      { role: 'user' as const, content: 'second turn' },
    ],
  };
  const second = await a.generate(next, ctx);
  const third = await a.generate(
    {
      ...next,
      messages: [
        ...next.messages,
        { role: 'assistant', content: '{}' },
        { role: 'user', content: 'third turn' },
      ],
    },
    ctx,
  );
  assert.equal(first.conversationId, second.conversationId);
  assert.equal(first.conversationId, third.conversationId);
  assert.notEqual(first.conversationId, other.conversationId);
  assert.equal(prompts[2]?.prompt, 'second turn');
  assert.equal(prompts[3]?.prompt, 'third turn');
  await provider.close();
  await assert.rejects(async () => a.generate(request, ctx), /abort/i);
  await assert.rejects(async () => b.generate(request, ctx), /abort/i);
});
function adapter(run: AgentAdapter['run']): AgentAdapter {
  return {
    id: 'codex',
    capabilities: {
      outputLimit: 'result',
      resume: true,
      cancellation: true,
      textStreaming: false,
    },
    run,
  };
}
test('each batch provider continues its own native thread through fix rounds', async (t) => {
  const inputs: AdapterContext[] = [];
  const calls: AgentCall[] = [];
  const sdk = adapter(async (c) => {
    inputs.push(c);
    assert.deepEqual(await readdir(c.workspace), []);
    assert.deepEqual(Object.keys(c.agent).sort(), ['instructions', 'name']);
    const id = c.state.threadId ?? 'thread-' + inputs.length;
    c.setState({ threadId: id });
    return { output: '{}', reportedModel: 'resolved', usage: { inputTokens: 5, outputTokens: 3 } };
  });
  const options = {
    stateDirectory: await storage(t),
    client: 'codex' as const,
    adapter: sdk,
    onResult: async (call: AgentCall) => {
      calls.push(call);
    },
  };
  const labeler = new AnyAgentModelProvider({ ...options, role: 'labeler' });
  const namer = new AnyAgentModelProvider({ ...options, role: 'namer' });
  t.after(() => labeler.close());
  t.after(() => namer.close());
  await labeler.generate(request, ctx);
  await namer.generate(request, ctx);
  await labeler.generate(
    {
      ...request,
      messages: [
        ...request.messages,
        { role: 'assistant', content: '{}' },
        { role: 'user', content: 'correct the title' },
      ],
    },
    ctx,
  );
  await namer.generate(
    {
      ...request,
      messages: [
        ...request.messages,
        { role: 'assistant', content: '{}' },
        { role: 'user', content: 'shorten the name' },
      ],
    },
    ctx,
  );
  assert.equal(inputs[2]?.prompt, 'correct the title');
  assert.equal(inputs[3]?.prompt, 'shorten the name');
  assert.deepEqual(
    calls.map((c) => c.continued),
    [false, false, true, true],
  );
  assert.equal(calls[0]?.nativeSessionId, calls[2]?.nativeSessionId);
  assert.equal(calls[1]?.nativeSessionId, calls[3]?.nativeSessionId);
  assert.equal(new Set(calls.map((c) => c.nativeSessionId)).size, 2);
  assert.equal(new Set(calls.map((c) => c.runId)).size, 4);
  assert.equal(calls[0]?.identitySource, 'thread-model');
  assert.deepEqual(
    inputs.map((c) => c.maxOutputTokens),
    [10, 10, 10, 10],
  );
  await labeler.close();
  await labeler.generate(request, ctx);
  assert.notEqual(calls[4]?.sessionId, calls[0]?.sessionId);
  for (const c of inputs.slice(0, 4)) await access(c.workspace);
});

test('Claude on user settings gets the instructions at the top of its first prompt', async (t) => {
  const prompts: string[] = [];
  const options = {
    stateDirectory: await storage(t),
    client: 'claude' as const,
    role: 'labeler' as const,
    adapter: {
      ...adapter(async (c) => {
        prompts.push(c.prompt);
        return { output: '{}', usage: { inputTokens: 1, outputTokens: 1 } };
      }),
      id: 'claude',
    },
  };
  const system = request.messages.find((m) => m.role === 'system')!.content;
  const provider = new AnyAgentModelProvider(options);
  t.after(() => provider.close());
  await provider.generate(request, ctx);
  await provider.generate(
    {
      ...request,
      messages: [
        ...request.messages,
        { role: 'assistant', content: '{}' },
        { role: 'user', content: 'fix it' },
      ],
    },
    ctx,
  );
  assert.ok(prompts[0]!.startsWith(`<system>\n${system}\n</system>\n\n`));
  assert.equal(prompts[1], 'fix it');
  const native = new AnyAgentModelProvider({ ...options, inlineInstructions: false });
  t.after(() => native.close());
  await native.generate(request, ctx);
  assert.ok(!prompts[2]!.includes('<system>'));
});

test('rejected usage never advances the labeler and unsuccessful outputs are withheld', async (t) => {
  const calls: AgentCall[] = [];
  let count = 0;
  const provider = new AnyAgentModelProvider({
    stateDirectory: await storage(t),
    client: 'codex',
    role: 'labeler',
    adapter: adapter(async () => ({
      output: 'rejected',
      usage: ++count === 1 ? { outputTokens: 3 } : { inputTokens: 1, outputTokens: 11 },
    })),
    onResult: async (call, output) => {
      calls.push(call);
      assert.equal(output, '');
    },
  });
  t.after(() => provider.close());
  await assert.rejects(provider.generate(request, ctx), /usage/);
  await assert.rejects(provider.generate(request, ctx), /failed/);
  assert.deepEqual(
    calls.map((c) => [c.status, c.continued]),
    [
      ['failed', false],
      ['failed', false],
    ],
  );
  assert.notEqual(calls[0]?.sessionId, calls[1]?.sessionId);
});

test('Claude authentication failures explain user configuration without exposing failed output', async (t) => {
  const calls: AgentCall[] = [],
    secret = 'PRIVATE-TRANSPORT-CREDENTIAL';
  const provider = new AnyAgentModelProvider({
    stateDirectory: await storage(t),
    client: 'claude',
    role: 'labeler',
    adapter: {
      ...adapter(async (c) => {
        c.emit({ type: 'message.completed', text: 'Not logged in · Please run /login ' + secret });
        throw new Error('Claude returned an API error.');
      }),
      id: 'claude',
    },
    onResult: async (call, output) => {
      calls.push(call);
      assert.equal(output, '');
    },
  });
  t.after(() => provider.close());
  await assert.rejects(provider.generate(request, ctx), (error: Error) => {
    assert.match(error.message, /Claude is not logged in/);
    assert.match(error.message, /~\/.tracemetis\/config.json/);
    assert.match(error.message, /Private journal: .*\.jsonl/);
    assert.ok(!error.message.includes(secret));
    return true;
  });
  assert.equal(calls[0]!.failure?.code, 'authentication-required');
  assert.ok(!JSON.stringify(calls).includes(secret));
});

test('unrecognized transport failures keep raw errors private and still provide a journal location', async (t) => {
  let recorded: AgentCall | undefined;
  const secret = 'SECRET-IN-TRANSPORT-ERROR';
  const provider = new AnyAgentModelProvider({
    stateDirectory: await storage(t),
    client: 'codex',
    role: 'labeler',
    adapter: adapter(async () => {
      throw new Error('Gateway rejected bearer ' + secret);
    }),
    onResult: async (call, output) => {
      recorded = call;
      assert.equal(output, '');
    },
  });
  t.after(() => provider.close());
  await assert.rejects(provider.generate(request, ctx), (error: Error) => {
    assert.match(error.message, /Private journal:/);
    assert.ok(!error.message.includes(secret));
    return true;
  });
  assert.equal(recorded?.failure?.code, 'backend');
  assert.ok(!JSON.stringify(recorded).includes(secret));
});

test('unreachable endpoints and refused keys are told apart from other failures, privately', async (t) => {
  const secret = 'SECRET-IN-TRANSPORT-ERROR';
  const cases: [error: string, code: string][] = [
    ['connect ECONNREFUSED 10.0.0.1:443 ' + secret, 'unavailable'],
    ['Upstream answered 503 Service Unavailable ' + secret, 'unavailable'],
    ['401 Unauthorized for bearer ' + secret, 'authentication-rejected'],
    ['Pi response stopped with length. ' + secret, 'output-limit'],
    [
      "Tencent: an empty reply (the model answered nothing; try again) — cut at its length, the whole output spent on reasoning (the request's limit was 8000 tokens: raise max_tokens in the agent, or ask for less reasoning) " +
        secret,
      'output-limit',
    ],
    ['400 Bad Request: max_tokens (16000) exceeds the model limit of 8192 ' + secret, 'backend'],
    [
      '429: Number of request output tokens has exceeded your per-minute rate limit ' + secret,
      'backend',
    ],
  ];
  for (const [message, code] of cases) {
    let recorded: AgentCall | undefined;
    const provider = new AnyAgentModelProvider({
      stateDirectory: await storage(t),
      client: 'codex',
      role: 'labeler',
      adapter: adapter(async () => {
        throw new Error(message);
      }),
      onResult: async (call) => {
        recorded = call;
      },
    });
    t.after(() => provider.close());
    await assert.rejects(provider.generate(request, ctx), (error: Error) => {
      assert.ok(!error.message.includes(secret));
      return true;
    });
    assert.equal(recorded?.failure?.code, code, message);
    assert.ok(!JSON.stringify(recorded).includes(secret));
  }
});

test('aborting an in-flight SDK turn cancels the underlying run and preserves recovery state', async (t) => {
  const ac = new AbortController();
  let workspace = '';
  const provider = new AnyAgentModelProvider({
    stateDirectory: await storage(t),
    client: 'codex',
    role: 'namer',
    adapter: adapter(async (c) => {
      workspace = c.workspace;
      setImmediate(() => ac.abort(new Error('cancel test')));
      await new Promise<void>((resolve) =>
        c.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      return { output: '' };
    }),
  });
  await assert.rejects(provider.generate(request, { ...ctx, signal: ac.signal }), /cancel test/);
  await access(workspace);
});

test('named service configuration requires environment references and clean credential-free URLs', () => {
  const service = {
    model: 'x',
    baseURL: 'https://gateway.example',
    apiKey: { env: 'TEAM_KEY' },
    type: 'litellm',
  };
  assert.deepEqual(parseServices(JSON.stringify({ team: service })), { team: service });
  assert.throws(
    () => parseServices(JSON.stringify({ team: { ...service, apiKey: 'plaintext' } })),
    /environment/,
  );
  assert.throws(
    () =>
      parseServices(
        JSON.stringify({ team: { ...service, baseURL: 'https://x:y@gateway.example' } }),
      ),
    /Invalid LLM/,
  );
});

for (const client of ['claude', 'codex', 'pi', 'cursor', 'codebuddy', 'antigravity'] as const) {
  test(`${client} keeps isolated sessions and resumes across provider instances`, async (t) => {
    const stateDirectory = await storage(t);
    const before = { ...process.env };
    const calls: AgentCall[] = [];
    const inputs: AdapterContext[] = [];
    const sdk = {
      ...adapter(async (c) => {
        inputs.push(c);
        c.setState({
          sessionId: c.state.sessionId ?? 'native',
          threadId: c.state.threadId ?? 'native',
          entries: ['history'],
        });
        return { output: '{}', usage: { inputTokens: 1, outputTokens: 1 } };
      }),
      id: client,
    };
    const options = {
      client,
      stateDirectory,
      adapter: sdk,
      role: 'labeler' as const,
      onResult: async (call: AgentCall) => {
        calls.push(call);
      },
    };
    const first = new AnyAgentModelProvider(options);
    await first.generate(request, ctx);
    await first.close();
    const id = calls[0]!.sessionId;
    const store = new FileSessionStore(join(stateDirectory, 'agents', client, 'sessions'));
    const snapshot = (await store.load(id))!;
    assert.ok(
      snapshot.options.workspace.startsWith(join(stateDirectory, 'agents', client, 'workspaces')),
    );
    await access(snapshot.options.workspace);
    assert.equal((await stat(join(store.directory, id + '.json'))).mode & 0o777, 0o600);
    const second = new AnyAgentModelProvider({ ...options, resumeSessionId: id });
    await second.generate(request, ctx);
    await second.close();
    assert.equal(calls[1]?.sessionId, id);
    assert.equal(calls[1]?.continued, true);
    assert.equal(inputs[1]?.workspace, inputs[0]?.workspace);
    assert.equal(inputs[1]?.state.sessionId, 'native');
    assert.equal((await store.load(id))?.messages.length, 4);
    const mismatch = new AnyAgentModelProvider({ ...options, resumeSessionId: id });
    await assert.rejects(
      mismatch.generate({ ...request, model: 'other' }, ctx),
      /same backend, model and service/,
    );
    assert.ok(
      JSON.stringify({ ...process.env }) === JSON.stringify(before),
      'parent environment changed',
    );
  });
}

test('different backends and concurrent providers never share session directories', async (t) => {
  const stateDirectory = await storage(t);
  const workspaces: string[] = [];
  const clients: AgentClient[] = [
    'claude',
    'codex',
    'pi',
    'cursor',
    'codebuddy',
    'antigravity',
    'claude',
  ];
  await Promise.all(
    clients.map(async (client) => {
      const provider = new AnyAgentModelProvider({
        stateDirectory,
        client,
        role: 'namer',
        adapter: {
          ...adapter(async (c) => {
            workspaces.push(c.workspace);
            assert.ok(c.workspace.startsWith(join(stateDirectory, 'agents', client, 'workspaces')));
            return { output: '{}', usage: { inputTokens: 1, outputTokens: 1 } };
          }),
          id: client,
        },
      });
      await provider.generate(request, ctx);
      await provider.close();
    }),
  );
  assert.equal(new Set(workspaces).size, clients.length);
});

test('effortForClient maps extended reasoning levels to each backend', () => {
  assert.equal(effortForClient('codex', 'xhigh'), 'xhigh');
  assert.equal(effortForClient('codex', 'ultra'), 'ultra');
  assert.equal(effortForClient('codex', 'off'), 'none');
  assert.equal(effortForClient('pi', 'none'), 'off');
  assert.equal(effortForClient('pi', 'xhigh'), 'xhigh');
  assert.equal(effortForClient('claude', 'max'), 'max');
  assert.equal(effortForClient('claude', 'ultra'), undefined);
  assert.equal(effortForClient('cursor', 'high'), undefined);
});

test('AnyAgentModelProvider Codex labelling falls back or omits unsupported pipeline effort', async (t) => {
  const stateDirectory = await storage(t);
  const fixture = fileURLToPath(new URL('./fixtures/anyagent/codex-server.mjs', import.meta.url));
  const readTurns = async (file: string) =>
    (await readFile(file, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const runLabel = async (scenario: string, logFile: string, override?: 'medium') => {
    const provider = new AnyAgentModelProvider({
      client: 'codex',
      role: 'labeler',
      ...(override ? { effort: override } : {}),
      stateDirectory,
      adapter: (effort) =>
        new CodexAdapter({
          command: process.execPath,
          args: [fixture],
          env: {
            ...process.env,
            CODEX_HOME: join(stateDirectory, `home-${scenario}`),
            FIXTURE_SCENARIO: scenario,
            FIXTURE_LOG: logFile,
          },
          effort,
        }),
    });
    t.after(() => provider.close());
    await provider.generate({ ...request, model: undefined, effort: 'high' }, ctx);
  };

  // Without defaultReasoningEffort: pipeline's high is omitted, explicit medium is sent.
  const noDefaultLog = join(stateDirectory, 'turns-no-default.jsonl');
  await runLabel('medium-only-no-default', noDefaultLog);
  await runLabel('medium-only-no-default', noDefaultLog, 'medium');
  const noDefaultTurns = await readTurns(noDefaultLog);
  assert.equal(noDefaultTurns.length, 2);
  assert.equal('effort' in noDefaultTurns[0]!, false);
  assert.equal(noDefaultTurns[1]!.effort, 'medium');

  // With defaultReasoningEffort: 'medium': pipeline's high falls back to 'medium'.
  const withDefaultLog = join(stateDirectory, 'turns-with-default.jsonl');
  await runLabel('medium-only', withDefaultLog);
  assert.deepEqual(
    (await readTurns(withDefaultLog)).map((turn) => turn.effort),
    ['medium'],
  );
});

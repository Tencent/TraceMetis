import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AnyAgent,
  ClaudeAdapter,
  CodexAdapter,
  FileSessionStore,
  mergeModelChoices,
  type ModelChoice,
} from '@tracemetis/anyagent';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { collect, temporary } from './anyagent-helpers.ts';

const fixture = fileURLToPath(new URL('./fixtures/anyagent/codex-server.mjs', import.meta.url));
test('Codex cancellation interrupts and disposes the child process', async (t) => {
  const workspace = await temporary(t);
  const runtime = new AnyAgent({
    adapters: [
      new CodexAdapter({
        command: process.execPath,
        args: [fixture],
        env: { ...process.env, FIXTURE_SCENARIO: 'wait' },
      }),
    ],
  });
  const run = (
    await runtime.createSession(
      { name: 'Cancel', instructions: 'Go' },
      { backend: 'codex', workspace },
    )
  ).start('Go');
  for await (const event of run.events()) if (event.type === 'message.delta') run.cancel();
  assert.equal((await run.result()).status, 'cancelled');
});
test('missing backend executable fails with a terminal result', async (t) => {
  const workspace = await temporary(t);
  const runtime = new AnyAgent({
    adapters: [new CodexAdapter({ command: '/no-such-anyagent-executable' })],
  });
  const run = (
    await runtime.createSession(
      { name: 'Missing', instructions: 'Go' },
      { backend: 'codex', workspace },
    )
  ).start('Go');
  await collect(run);
  assert.equal((await run.result()).status, 'failed');
});

test('text-only Claude keeps its own session, excludes tools and counts cache tokens per turn', async (t) => {
  const workspace = await temporary(t);
  let calls = 0;
  const query = async function* ({ options }: { options: Options }) {
    assert.equal(options.resume, calls++ ? 'analysis-session' : undefined);
    assert.deepEqual(options.tools, []);
    assert.deepEqual(options.mcpServers, {});
    assert.equal(options.systemPrompt, 'Return JSON.');
    assert.equal(options.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '20');
    yield {
      type: 'system',
      subtype: 'init',
      session_id: 'analysis-session',
      tools: [],
      mcp_servers: [],
    };
    yield {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: '{}',
      usage: {
        input_tokens: 5,
        cache_creation_input_tokens: 3,
        cache_read_input_tokens: 8,
        output_tokens: 2,
      },
      modelUsage: { actual: {} },
    };
  };
  const runtime = new AnyAgent({
    adapters: [new ClaudeAdapter({ load: async () => ({ query }) })],
  });
  const session = await runtime.createSession(
    { name: 'labeler', instructions: 'Return JSON.' },
    { backend: 'claude', workspace, model: 'alias' },
  );
  for (const message of ['label', 'revise']) {
    const r = await session.start(message, { maxOutputTokens: 20 }).result();
    assert.equal(r.status, 'completed');
    assert.equal(r.requestedModel, 'alias');
    assert.equal(r.reportedModel, 'actual');
    assert.deepEqual(r.usage, { inputTokens: 16, outputTokens: 2 });
  }
  await runtime.close();
});

test('text-only Codex disables environments, rejects ambient context and enforces output usage', async (t) => {
  const workspace = await temporary(t);
  for (const scenario of ['text', 'text-tools', 'text-input', 'text-usage', 'text-cap']) {
    const runtime = new AnyAgent({
      adapters: [
        new CodexAdapter({
          command: process.execPath,
          args: [fixture],
          env: { ...process.env, FIXTURE_SCENARIO: scenario },
        }),
      ],
    });
    const session = await runtime.createSession(
      { name: 'reviewer', instructions: 'Review' },
      { backend: 'codex', workspace, model: 'requested' },
    );
    const result = await session.start('Inspect', { maxOutputTokens: 10 }).result();
    assert.equal(
      result.status,
      scenario === 'text' ? 'completed' : 'failed',
      JSON.stringify(result),
    );
    if (scenario === 'text') {
      assert.equal(result.reportedModel, 'resolved');
      assert.equal(session.snapshot.state.threadId, 'thread-fixture');
    }
    await runtime.close();
  }
});

test('Claude scopes environment overrides to each SDK child and resumes from durable storage', async (t) => {
  const workspace = await temporary(t);
  const before = { ...process.env };
  const roots = [join(workspace, 'one'), join(workspace, 'two')];
  const run = async (root: string) => {
    const store = new FileSessionStore(join(root, 'sessions'));
    const definition = { name: 'isolated', instructions: 'Text' };
    let calls = 0;
    const load = async () => ({
      query: async function* ({ options }: { options: Options }) {
        assert.equal(options.env?.CLAUDE_CONFIG_DIR, root);
        assert.equal(options.env?.PATH, before.PATH);
        assert.equal(options.resume, calls++ ? root : undefined);
        assert.notEqual(options.persistSession, false);
        yield {
          type: 'result',
          subtype: 'success',
          session_id: root,
          result: '{}',
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      },
    });
    const runtime = () =>
      new AnyAgent({
        store,
        adapters: [new ClaudeAdapter({ load, env: { CLAUDE_CONFIG_DIR: root } })],
      });
    const first = runtime();
    const session = await first.createSession(definition, { backend: 'claude', workspace });
    assert.equal((await session.start('first').result()).status, 'completed');
    await first.close();
    const second = runtime();
    const resumed = await second.resumeSession(session.id, definition);
    assert.equal((await resumed.start('second').result()).status, 'completed');
    await second.close();
  };
  await Promise.all(roots.map(run));
  assert.ok(
    JSON.stringify({ ...process.env }) === JSON.stringify(before),
    'parent environment changed',
  );
});

test('local efforts fill missing capabilities but preserve an explicit empty list', () => {
  const local = { id: 'limited', supportedEfforts: ['medium'] };
  const merged = (live: ModelChoice) =>
    mergeModelChoices([live], [local], 'limited', ['low', 'high'])[0]!.supportedEfforts;
  assert.deepEqual(merged({ id: 'limited', supportedEfforts: [] }), []);
  assert.deepEqual(merged({ id: 'limited', supportedEfforts: ['low'] }), ['low']);
  assert.deepEqual(merged({ id: 'limited' }), ['medium']);
});

test('Codex respects model-specific effort capabilities in turn/start payloads', async (t) => {
  const workspace = await temporary(t);
  const runScenario = async (
    scenario: string,
    turns: readonly { prompt: string; effort?: string; fallback?: string }[],
    config?: string,
  ) => {
    const logFile = join(workspace, `${scenario}.jsonl`);
    const codexHome = join(workspace, `home-${scenario}`);
    if (config) {
      await mkdir(codexHome);
      await writeFile(join(codexHome, 'config.toml'), config);
    }
    let requestedEffort: string | undefined;
    let fallbackEffort: string | undefined;
    const adapter = new CodexAdapter({
      command: process.execPath,
      args: [fixture],
      env: {
        ...process.env,
        CODEX_HOME: codexHome,
        FIXTURE_SCENARIO: scenario,
        FIXTURE_LOG: logFile,
      },
      effort: () => requestedEffort,
      fallbackEffort: () => fallbackEffort,
    });
    const discovered = await adapter.listModels(AbortSignal.timeout(10_000));
    const runtime = new AnyAgent({ adapters: [adapter] });
    try {
      const session = await runtime.createSession(
        { name: 'labeler', instructions: 'Label' },
        { backend: 'codex', workspace },
      );
      for (const turn of turns) {
        requestedEffort = turn.effort;
        fallbackEffort = turn.fallback;
        assert.equal((await session.start(turn.prompt).result()).status, 'completed');
      }
    } finally {
      await runtime.close();
    }
    const payloads = (await readFile(logFile, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    return { discovered, payloads };
  };

  // With defaultReasoningEffort: 'medium', unsupported 'high'/'low' fall back to 'medium'.
  const withDefault = await runScenario('medium-only', [
    { prompt: 'Label 1', effort: 'high' },
    { prompt: 'Label 2', effort: 'medium' },
    { prompt: 'Ping', effort: 'low' },
  ]);
  assert.deepEqual(withDefault.discovered, [
    {
      id: 'codex-medium',
      name: 'Codex Medium',
      isDefault: true,
      supportedEfforts: ['medium'],
      defaultEffort: 'medium',
    },
  ]);
  assert.deepEqual(
    withDefault.payloads.map((p) => p.effort),
    ['medium', 'medium', 'medium'],
  );

  // Without defaultReasoningEffort, unsupported efforts fall back to fallbackEffort or omit effort.
  const noDefault = await runScenario('medium-only-no-default', [
    { prompt: 'Label 1', effort: 'high' },
    { prompt: 'Label 2', effort: 'medium' },
    { prompt: 'Ping configured', effort: 'low', fallback: 'medium' },
    { prompt: 'Ping default', effort: 'low' },
  ]);
  assert.equal('effort' in noDefault.payloads[0]!, false);
  assert.equal(noDefault.payloads[1]!.effort, 'medium');
  assert.equal(noDefault.payloads[2]!.effort, 'medium');
  assert.equal('effort' in noDefault.payloads[3]!, false);

  // Naming a default model locally must not enable efforts the server explicitly rules out.
  const noEffort = await runScenario(
    'no-effort',
    [
      { prompt: 'Ping', effort: 'low', fallback: 'medium' },
      { prompt: 'Label', effort: 'high' },
      { prompt: 'Explicit override', effort: 'medium' },
    ],
    'model = "resolved"\n',
  );
  assert.deepEqual(noEffort.discovered[0]!.supportedEfforts, []);
  assert.equal(noEffort.payloads.length, 3);
  for (const payload of noEffort.payloads) assert.equal('effort' in payload, false);
});

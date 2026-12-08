import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import {
  ClaudeAdapter,
  CodeBuddyAdapter,
  CodexAdapter,
  CursorAdapter,
  PiAdapter,
} from '@tracemetis/anyagent';

const fixture = fileURLToPath(new URL('./fixtures/anyagent/codex-server.mjs', import.meta.url));
const signal = () => AbortSignal.timeout(10_000);

/** A fake SDK session: it answers the listing and records whether a message was sent. */
function listingSession(rows: unknown[]) {
  const seen: { options?: Record<string, unknown>; sent: boolean; closed: boolean } = {
    sent: false,
    closed: false,
  };
  const query = ({
    prompt,
    options,
  }: {
    prompt: AsyncIterable<unknown>;
    options: Record<string, unknown>;
  }) => {
    seen.options = options;
    void prompt[Symbol.asyncIterator]()
      .next()
      .then((message) => {
        if (!message.done) seen.sent = true;
      });
    return {
      supportedModels: async () => rows,
      close: () => {
        seen.closed = true;
      },
    };
  };
  return { query, seen };
}

test('Claude lists its models without a turn or tools, and closes the session', async () => {
  const { query, seen } = listingSession([
    { value: 'default', displayName: 'Default (recommended)', description: 'Opus 5' },
    { value: 'sonnet', displayName: 'Sonnet', description: '' },
    { value: 'sonnet', displayName: 'Sonnet again' },
    { displayName: 'No id' },
  ]);
  const adapter = new ClaudeAdapter({ load: async () => ({ query }) });
  assert.deepEqual(await adapter.listModels(signal()), [
    { id: 'default', name: 'Default (recommended)', description: 'Opus 5', isDefault: true },
    { id: 'sonnet', name: 'Sonnet' },
  ]);
  assert.deepEqual(seen.options?.tools, []);
  assert.deepEqual(seen.options?.mcpServers, {});
  assert.equal(seen.closed, true);
  assert.equal(seen.sent, false);
});

test('CodeBuddy reads the id and name fields its CLI answers with', async () => {
  const { query, seen } = listingSession([
    { id: 'claude-sonnet-5', name: 'Claude-Sonnet-5' },
    { id: 'echo', name: 'echo' },
  ]);
  const adapter = new CodeBuddyAdapter({
    load: async () => ({ query }),
    env: { CODEBUDDY_TEST: '1' },
  });
  assert.deepEqual(await adapter.listModels(signal()), [
    { id: 'claude-sonnet-5', name: 'Claude-Sonnet-5' },
    { id: 'echo' },
  ]);
  assert.equal((seen.options?.env as Record<string, string>).CODEBUDDY_TEST, '1');
  assert.ok((seen.options?.abortController as AbortController).signal.aborted);
  assert.equal(seen.sent, false);
});

test('CodeBuddy checks accountInfo when present and cleans up the query session', async () => {
  let account: Record<string, unknown> = {};
  let cleaned = false;
  const adapter = new CodeBuddyAdapter({
    load: async () => ({
      query: () => ({
        accountInfo: async () => account,
        supportedModels: async () => [{ id: 'glm-5.0', name: 'GLM-5.0' }],
        cleanup: () => {
          cleaned = true;
        },
      }),
    }),
  });
  await assert.rejects(adapter.listModels(signal()), { code: 'AUTHENTICATION_REQUIRED' });
  assert.equal(cleaned, true);

  cleaned = false;
  account = { userId: 'u-1', token: 'tok-1' };
  assert.deepEqual(await adapter.listModels(signal()), [{ id: 'glm-5.0', name: 'GLM-5.0' }]);
  assert.equal(cleaned, true);
});

test('CodeBuddy escalates to SIGKILL when its child process does not exit after cleanup', async () => {
  const graceful = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
    kill: () => {
      graceful.killed = true;
      return true;
    },
  });
  const fastAdapter = new CodeBuddyAdapter({
    exitGraceMs: 20,
    load: async () => ({
      query: () => ({
        accountInfo: async () => ({ userId: 'u-1', token: 'tok-1' }),
        supportedModels: async () => [{ id: 'glm-5.0', name: 'GLM-5.0' }],
        transport: { process: graceful },
        cleanup: () => {
          graceful.exitCode = 0;
          graceful.emit('close', 0, null);
        },
      }),
    }),
  });
  assert.deepEqual(await fastAdapter.listModels(signal()), [{ id: 'glm-5.0', name: 'GLM-5.0' }]);
  assert.equal(graceful.killed, false);

  const signals: (NodeJS.Signals | number | undefined)[] = [];
  const hung = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: (sig?: NodeJS.Signals | number) => {
      signals.push(sig);
      hung.signalCode = 'SIGKILL';
      hung.emit('close', null, 'SIGKILL');
      return true;
    },
  });
  const hungAdapter = new CodeBuddyAdapter({
    exitGraceMs: 20,
    load: async () => ({
      query: () => ({
        accountInfo: async () => ({ userId: 'u-1', token: 'tok-1' }),
        supportedModels: async () => [{ id: 'glm-5.0', name: 'GLM-5.0' }],
        transport: { process: hung },
        cleanup: () => {},
      }),
    }),
  });
  assert.deepEqual(await hungAdapter.listModels(signal()), [{ id: 'glm-5.0', name: 'GLM-5.0' }]);
  assert.deepEqual(signals, ['SIGKILL']);
});

test('CodeBuddy without a query function says it cannot list models', async () => {
  const adapter = new CodeBuddyAdapter({
    load: async () => ({
      unstable_v2_createSession: () => ({}),
      unstable_v2_resumeSession: () => ({}),
    }),
  });
  await assert.rejects(adapter.listModels(signal()), { code: 'SDK_UNAVAILABLE' });
});

test('Codex pages through model/list and leaves out hidden models', async () => {
  const adapter = new CodexAdapter({ command: process.execPath, args: [fixture] });
  assert.deepEqual(await adapter.listModels(signal()), [
    { id: 'gpt-a', name: 'GPT A', isDefault: true },
    { id: 'gpt-b' },
  ]);
});

test('Codex reports a missing command', async () => {
  const adapter = new CodexAdapter({ command: '/no-such-anyagent-executable' });
  await assert.rejects(adapter.listModels(signal()), { code: 'ENOENT' });
});

test('Cursor lists the models of its account', async () => {
  const adapter = new CursorAdapter({
    models: async () => [
      { id: 'auto-smart', displayName: 'Auto', variants: [] },
      { id: 'gpt-5.5', displayName: 'GPT-5.5', description: 'Fast' },
    ],
  });
  assert.deepEqual(await adapter.listModels(signal()), [
    { id: 'auto-smart', name: 'Auto' },
    { id: 'gpt-5.5', name: 'GPT-5.5', description: 'Fast' },
  ]);
});

test('Cursor needs the host to say how its account is asked', async () => {
  await assert.rejects(new CursorAdapter().listModels(signal()), { code: 'SDK_UNAVAILABLE' });
});

test('Pi lists the models of logged-in providers as provider/model, without the network', async () => {
  let created: Record<string, unknown> | undefined;
  const adapter = new PiAdapter({
    agentDir: '/pi-home',
    load: async () => ({
      getAgentDir: () => '/elsewhere',
      ModelRuntime: {
        create: async (options: Record<string, unknown>) => {
          created = options;
          return {
            getAvailable: async () => [
              { provider: 'anthropic', id: 'claude-opus-5', name: 'Claude Opus 5' },
              { provider: 'openrouter', id: 'meta/llama', name: 'meta/llama' },
            ],
          };
        },
      },
    }),
  });
  assert.deepEqual(await adapter.listModels(signal()), [
    { id: 'anthropic/claude-opus-5', name: 'Claude Opus 5' },
    { id: 'openrouter/meta/llama', name: 'meta/llama' },
  ]);
  assert.equal(created?.authPath, '/pi-home/auth.json');
  assert.equal(created?.allowModelNetwork, false);
});

test('A cancelled listing stops waiting for the agent', async () => {
  const adapter = new CursorAdapter({ models: () => new Promise(() => {}) });
  const controller = new AbortController();
  const listing = adapter.listModels(controller.signal);
  controller.abort(new Error('stopped'));
  await assert.rejects(listing, /stopped/);
});

import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { CliModelProvider, decodeCliResponse } from '@tracemetis/model-cli';
import type { ModelRequest, RunContext } from '@tracemetis/core';

const context: RunContext = {
  runId: 'test',
  signal: new AbortController().signal,
  budget: { maxModelCalls: 4, maxInputTokens: 1000, maxOutputTokens: 1000, maxRepairRounds: 1 },
};
const request: ModelRequest = {
  model: 'test-model',
  maxOutputTokens: 100,
  messages: [
    { role: 'system', content: 'Do not use tools.' },
    { role: 'user', content: '中文 $(touch /tmp/never-execute-model-input)' },
  ],
};
function claude(content = '{"ok":true}') {
  return {
    is_error: false,
    subtype: 'success',
    result: content,
    usage: {
      input_tokens: 10,
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 30,
      output_tokens: 5,
    },
    modelUsage: { 'reported-model': {} },
  };
}
const codex = (itemType = 'agent_message') =>
  [
    { type: 'thread.started', thread_id: 'fresh' },
    { type: 'item.completed', item: { type: itemType, text: '{"ok":true}' } },
    {
      type: 'turn.completed',
      usage: { input_tokens: 40, cached_input_tokens: 20, output_tokens: 6 },
    },
  ]
    .map((e) => JSON.stringify(e))
    .join('\n');
async function fixture(t: TestContext, body: string) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'model-cli-test-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = join(directory, 'client.mjs');
  await writeFile(executable, '#!/usr/bin/env node\n' + body, { mode: 0o755 });
  return { directory, executable };
}

test('CLI decoders require usage and reject tools, failure and incomplete turns', () => {
  const response = decodeCliResponse('claude', JSON.stringify(claude()), 'requested');
  assert.equal(response.model, 'reported-model');
  assert.equal(response.inputTokens, 60);
  assert.equal(decodeCliResponse('codex', codex(), 'configured-model').inputTokens, 40);
  assert.throws(
    () => decodeCliResponse('claude', JSON.stringify({ ...claude(), is_error: true }), 'm'),
    /successfully/,
  );
  assert.throws(
    () => decodeCliResponse('claude', JSON.stringify({ ...claude(), usage: {} }), 'm'),
    /usage/,
  );
  assert.throws(() => decodeCliResponse('codex', codex('command_execution'), 'm'), /tool activity/);
  assert.throws(() => decodeCliResponse('codex', '{"type":"turn.failed"}', 'm'), /failed/);
  assert.throws(() => decodeCliResponse('codex', '{"type":"turn.started"}', 'm'), /Incomplete/);
});

test('Claude client starts isolated without tools and passes input on stdin without shell expansion', async (t) => {
  const { directory, executable } = await fixture(
    t,
    `
import {writeFile} from 'node:fs/promises';
let prompt=''; for await (const chunk of process.stdin) prompt+=chunk;
await writeFile(new URL('./captured.json', import.meta.url),JSON.stringify({prompt,args:process.argv.slice(2),cwd:process.cwd(),native:process.env.CLAUDE_CONFIG_DIR,cap:process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS}));
process.stdout.write(${JSON.stringify(JSON.stringify(claude('中文')))});
`,
  );
  let recorded = 0;
  const provider = new CliModelProvider({
    stateDirectory: directory,
    client: 'claude',
    executable,
    onCall: async (call) => {
      recorded++;
      assert.equal(call.reportedModel, 'reported-model');
    },
  });
  assert.equal((await provider.generate(request, context)).content, '中文');
  const captured = JSON.parse(await readFile(join(directory, 'captured.json'), 'utf8')) as {
    prompt: string;
    args: string[];
    cwd: string;
    native: string;
    cap: string;
  };
  assert.match(captured.prompt, /\$\(touch/);
  assert.equal(captured.args[captured.args.indexOf('--tools') + 1], '');
  assert.ok(!captured.args.includes('--no-session-persistence'));
  assert.equal(captured.native, process.env.CLAUDE_CONFIG_DIR);
  assert.ok(captured.cwd.startsWith(join(directory, 'agents', 'claude', 'cli-workspaces')));
  assert.equal(captured.cap, '100');
  assert.notEqual(captured.cwd, process.cwd());
  await assert.rejects(readFile(join(captured.cwd, 'anything')), /ENOENT/);
  assert.equal(recorded, 1);
});

test('CLI client times out and redacts failed-process diagnostics', async (t) => {
  const hanging = await fixture(t, 'setInterval(()=>{},1000);');
  await assert.rejects(
    new CliModelProvider({
      client: 'codex',
      executable: hanging.executable,
      stateDirectory: hanging.directory,
      timeoutMs: 50,
    }).generate(request, context),
    /timeout/,
  );
  const failed = await fixture(t, 'process.stderr.write("secret-token"); process.exit(1);');
  await assert.rejects(
    new CliModelProvider({
      client: 'claude',
      executable: failed.executable,
      stateDirectory: failed.directory,
    }).generate(request, context),
    (error) => {
      assert.ok(error instanceof Error);
      assert.ok(!error.message.includes('secret-token'));
      return true;
    },
  );
});

test('CLI client honors abort and detects output limit violations', async (t) => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    new CliModelProvider({ client: 'codex' }).generate(request, {
      ...context,
      signal: controller.signal,
    }),
  );
  const big = await fixture(
    t,
    `process.stdout.write(${JSON.stringify(JSON.stringify(claude()))});`,
  );
  await assert.rejects(
    new CliModelProvider({
      client: 'claude',
      executable: big.executable,
      stateDirectory: big.directory,
      maxResponseBytes: 10,
    }).generate(request, context),
    /too large/,
  );
  let rawSaved = false;
  await assert.rejects(
    new CliModelProvider({
      client: 'claude',
      executable: big.executable,
      stateDirectory: big.directory,
      onRawOutput: async (raw) => {
        rawSaved = raw.includes('usage');
      },
    }).generate({ ...request, maxOutputTokens: 1 }, context),
    /output token budget/,
  );
  assert.equal(rawSaved, true);
});

test('CLI clients inherit user configuration and omit absent model overrides', async (t) => {
  const before = { ...process.env };
  await Promise.all(
    (['claude', 'codex'] as const).map(async (client) => {
      const f = await fixture(
        t,
        `
import {writeFile} from 'node:fs/promises';
for await (const chunk of process.stdin) {}
await writeFile(new URL('./env.json', import.meta.url), JSON.stringify({native:process.env.${client === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'},cwd:process.cwd(),args:process.argv.slice(2)}));
process.stdout.write(${JSON.stringify(client === 'claude' ? JSON.stringify(claude()) : codex())});
`,
      );
      const provider = new CliModelProvider({
        client,
        executable: f.executable,
        stateDirectory: f.directory,
      });
      await provider.generate({ ...request, model: undefined }, context);
      const captured = JSON.parse(await readFile(join(f.directory, 'env.json'), 'utf8')) as {
        native: string;
        cwd: string;
        args: string[];
      };
      assert.equal(
        captured.native,
        before[client === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'],
      );
      assert.ok(!captured.args.includes('--model'));
      assert.ok(!captured.args.includes('--ignore-user-config'));
      assert.ok(captured.cwd.startsWith(join(f.directory, 'agents', client, 'cli-workspaces')));
      assert.ok(!captured.args.includes('--ephemeral'));
      assert.ok(!captured.args.some((a) => /effort/.test(a)), 'effort stays the user setting');
      await provider.generate({ ...request, model: undefined, effort: 'low' }, context);
      const { args } = JSON.parse(await readFile(join(f.directory, 'env.json'), 'utf8')) as {
        args: string[];
      };
      const effort =
        client === 'claude' ? ['--effort', 'low'] : ['-c', 'model_reasoning_effort="low"'];
      assert.ok(
        args.some((a, i) => a === effort[0] && args[i + 1] === effort[1]),
        args.join(' '),
      );
      await provider.generate({ ...request, model: undefined, effort: 'off' }, context);
      const offCall = JSON.parse(await readFile(join(f.directory, 'env.json'), 'utf8')) as {
        args: string[];
      };
      if (client === 'claude') assert.ok(!offCall.args.includes('--effort'));
      else assert.ok(offCall.args.includes('model_reasoning_effort="none"'));
    }),
  );
  assert.ok(
    JSON.stringify({ ...process.env }) === JSON.stringify(before),
    'parent environment changed',
  );
});

import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import process from 'node:process';
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const notify = (method, params) => send({ method, params });
const scenario = process.env.FIXTURE_SCENARIO ?? 'text';
const logPath = process.env.FIXTURE_LOG;
const mediumOnly =
  scenario === 'medium-only' ||
  scenario === 'medium-only-no-default' ||
  scenario === 'empty-list-medium-only';
const threadId = 'thread-fixture';
const turnId = 'turn-fixture';
const lines = createInterface({ input: process.stdin });
lines.on('close', () => process.exit(0));
lines.on('line', (line) => {
  void (async () => {
    const message = JSON.parse(line);
    if (message.method === 'initialize')
      return send({ id: message.id, result: { userAgent: 'fixture' } });
    if (message.method === 'initialized') return;
    if (message.method === 'model/list') {
      if (scenario === 'empty-list-medium-only')
        return send({ id: message.id, result: { data: [], nextCursor: null } });
      if (scenario === 'no-effort')
        return send({
          id: message.id,
          result: {
            data: [{ model: 'resolved', isDefault: true, supportedReasoningEfforts: [] }],
            nextCursor: null,
          },
        });
      if (mediumOnly)
        return send({
          id: message.id,
          result: {
            data: [
              {
                id: 'codex-medium',
                model: 'codex-medium',
                displayName: 'Codex Medium',
                isDefault: true,
                supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
                ...(scenario === 'medium-only' ? { defaultReasoningEffort: 'medium' } : {}),
              },
            ],
            nextCursor: null,
          },
        });
      return send({
        id: message.id,
        result: message.params.cursor
          ? { data: [{ id: 'gpt-b', model: 'gpt-b', displayName: 'gpt-b' }], nextCursor: null }
          : {
              data: [
                { id: 'gpt-a', model: 'gpt-a', displayName: 'GPT A', isDefault: true },
                { id: 'gpt-old', model: 'gpt-old', displayName: 'Old', hidden: true },
              ],
              nextCursor: 'page-2',
            },
      });
    }
    if (message.method === 'thread/start' || message.method === 'thread/resume') {
      if (scenario === 'external') {
        assert.ok(process.argv.includes('model_provider="anyagent_external"'));
        assert.ok(
          process.argv.includes(
            'model_providers.anyagent_external.base_url="http://localhost:4000/v1"',
          ),
        );
        assert.ok(!process.argv.join(' ').includes('codex-external-key'));
        assert.equal(message.params.modelProvider, 'anyagent_external');
        assert.equal(message.params.model, 'alias');
        const provider = message.params.config.model_providers.anyagent_external;
        assert.equal(provider.base_url, 'http://localhost:4000/v1');
        assert.equal(provider.wire_api, 'responses');
        assert.equal(provider.requires_openai_auth, false);
        assert.equal(process.env[provider.env_key], 'codex-external-key');
        assert.ok(!JSON.stringify(message).includes('codex-external-key'));
      }
      if (message.method === 'thread/start') assert.deepEqual(message.params.environments, []);
      for (const server of Object.values(message.params.config.mcp_servers))
        assert.deepEqual(server, { enabled: false });
      assert.equal(message.params.config.features.shell_tool, false);
      return send({
        id: message.id,
        result: {
          thread: { id: threadId },
          model:
            scenario === 'empty-list-medium-only'
              ? 'limited'
              : mediumOnly
                ? 'codex-medium'
                : 'resolved',
          instructionSources: [],
        },
      });
    }
    if (message.method === 'mcpServerStatus/list')
      return send({
        id: message.id,
        result: { data: scenario === 'text-tools' ? [{ name: 'ambient' }] : [] },
      });
    if (message.method === 'turn/interrupt') {
      send({ id: message.id, result: {} });
      return notify('turn/completed', { threadId, turn: { id: turnId, status: 'interrupted' } });
    }
    if (message.method === 'turn/start') {
      if (logPath) appendFileSync(logPath, JSON.stringify(message.params) + '\n');
      if (mediumOnly && message.params.effort !== undefined && message.params.effort !== 'medium') {
        return send({
          id: message.id,
          error: { code: -32602, message: `Unsupported effort: ${String(message.params.effort)}` },
        });
      }
      send({ id: message.id, result: { turn: { id: turnId } } });
      notify('turn/started', { threadId, turn: { id: turnId } });
      assert.deepEqual(message.params.environments, []);
      if (scenario === 'wait')
        return notify('item/agentMessage/delta', { threadId, turnId, delta: 'Working' });
      if (scenario === 'text-input')
        return send({
          id: 1001,
          method: 'item/tool/requestUserInput',
          params: { threadId, turnId },
        });
      if (scenario === 'external') {
        notify('item/completed', {
          threadId,
          turnId,
          item: { id: 'a1', type: 'agentMessage', text: 'External provider configured.' },
        });
        return notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
      }
      if (scenario !== 'text-usage')
        notify('thread/tokenUsage/updated', {
          threadId,
          tokenUsage: {
            last: { inputTokens: 20, outputTokens: scenario === 'text-cap' ? 11 : 2 },
          },
        });
      notify('item/completed', {
        threadId,
        item: { type: 'agentMessage', text: mediumOnly ? 'OK' : '{}' },
      });
      return notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
    }
  })().catch((error) => notify('error', { error: { message: error.message }, willRetry: false }));
});

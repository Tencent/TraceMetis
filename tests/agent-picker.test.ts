import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveAgents, type AgentOverrides } from '../packages/cli/dist/agents.js';
import { emptyConfig, writeConfig, type UserConfig } from '../packages/cli/dist/config.js';
import { configView } from '../packages/cli/dist/config-editor.js';
import type { AgentChoices, HealthEntry, HealthState } from '../plugins/web/src/shared/protocol.js';

const {
  createPickerState,
  loggedInAgentIds,
  preferredRunnerFor,
  prefilled,
  providerAgentIds,
  selectableAgentIds,
} = await import('../plugins/web/src/app/pages/agent-picker.ts');
const { overallStatus } = await import('../plugins/web/src/app/health-status.ts');
const { installedAgentOptions, preferredLocalAgent } =
  await import('../plugins/web/src/app/agent-table.ts');

const AGENTS = [
  { id: 'claude', label: 'Claude' },
  { id: 'codex', label: 'Codex' },
  { id: 'pi', label: 'Pi' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'codebuddy', label: 'CodeBuddy' },
  { id: 'antigravity', label: 'Antigravity' },
] as const;

function makeHealth(states: Partial<Record<string, HealthState>>): readonly HealthEntry[] {
  return AGENTS.map((a) => ({
    kind: 'agent' as const,
    id: a.id,
    label: a.label,
    state: states[a.id] ?? 'down',
    detail: '',
  }));
}

function makeConfig(overrides: Partial<UserConfig> = {}): UserConfig {
  return {
    ...emptyConfig(),
    prefill: 'settings',
    ...overrides,
  };
}

function toOverrides(choices: AgentChoices): AgentOverrides {
  return {
    default: choices.agent,
    ...choices.stages,
  };
}

test('health checking and unknown states preserve configured agents and models across rechecks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tm-picker-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  await writeConfig(path, () =>
    makeConfig({
      agent: { client: 'codex', model: 'gpt-5.4' },
      stages: { present: { model: 'o3' } },
    }),
  );
  const view = await configView(path);
  const checking = makeHealth({
    claude: 'checking',
    codex: 'checking',
    pi: 'unknown',
    cursor: 'down',
    codebuddy: 'missing',
    antigravity: 'signing-in',
  });
  assert.deepEqual(loggedInAgentIds(view, checking), ['claude', 'codex', 'pi']);

  const initial = prefilled(view, checking);
  assert.deepEqual(initial, {
    agent: { client: 'codex', model: 'gpt-5.4' },
    stages: { present: { model: 'o3' } },
  });

  const state = createPickerState(initial, checking);
  state.apply(view, checking);
  assert.equal(state.problem(), undefined);
  assert.deepEqual(state.value(), initial);

  // Background recheck transitions ok -> checking -> ok without wiping an edited model.
  const ok = makeHealth({ codex: 'ok' });
  state.apply(view, ok);
  state.rows.agent.model = 'gpt-5.4-mini';
  state.apply(view, makeHealth({ codex: 'checking' }));
  state.apply(view, ok);
  assert.equal(state.rows.agent.model, 'gpt-5.4-mini');
  assert.equal(state.rows.stages.present.model, 'o3');
  assert.deepEqual(state.value(), {
    agent: { client: 'codex', model: 'gpt-5.4-mini' },
    stages: { present: { model: 'o3' } },
  });
});

test('logged-out inherited and stage agents substitute a logged-in fallback and strip stale models', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tm-picker-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const config = makeConfig({
    agent: { client: 'claude', model: 'claude-opus-4-6' },
    stages: {
      name: { model: 'claude-haiku-4-5', effort: 'low' },
      organize: { client: 'pi', model: 'anthropic/claude-sonnet-4-5' },
      present: { client: 'codex', model: 'gpt-5.4' },
    },
  });
  await writeConfig(path, () => config);
  const view = await configView(path);
  const health = makeHealth({ claude: 'down', pi: 'down', codex: 'ok' });

  const initial = prefilled(view, health);
  assert.deepEqual(initial, {
    agent: {},
    stages: {
      name: { effort: 'low' },
      present: { client: 'codex', model: 'gpt-5.4' },
    },
  });

  const state = createPickerState(initial, health);
  state.apply(view, health);
  assert.equal(state.fallback(undefined).base.client, 'codex');
  assert.equal(
    state.fallback(undefined).from('client'),
    undefined,
    'substituted, not from Settings',
  );
  assert.equal(state.fallback('name').base.client, 'codex');
  assert.equal(state.fallback('name').from('client'), undefined);
  assert.equal(state.rows.stages.name.model, '');
  assert.equal(state.rows.stages.organize.client, '');
  assert.equal(state.rows.stages.organize.model, '');

  const choices = state.value();
  assert.deepEqual(choices, {
    agent: { client: 'codex' },
    stages: {
      name: { effort: 'low' },
      present: { client: 'codex', model: 'gpt-5.4' },
    },
  });

  const resolved = resolveAgents(config, toOverrides(choices));
  assert.deepEqual(resolved.stages, {
    label: { client: 'codex' },
    organize: { client: 'codex' },
    name: { client: 'codex', effort: 'low' },
    present: { client: 'codex', model: 'gpt-5.4' },
  });
});

test('external providers remain usable without own-login agents and enforce protocol compatibility', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tm-picker-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const providers = {
    gw: {
      protocol: 'anthropic-compatible' as const,
      baseURL: 'https://gw.example/v1',
      apiKey: 'sk-ant',
    },
    oa: {
      protocol: 'openai-compatible' as const,
      baseURL: 'https://oa.example/v1',
      apiKey: 'sk-oa',
    },
  };
  await writeConfig(path, () =>
    makeConfig({
      agent: { client: 'claude', provider: 'gw', model: 'claude-sonnet-4-5' },
      providers,
    }),
  );
  const view = await configView(path);
  const gwView = view.providers.find((p) => p.name === 'gw')!;
  const oaView = view.providers.find((p) => p.name === 'oa')!;
  const onlyCursorLoggedIn = makeHealth({
    claude: 'missing',
    codex: 'down',
    pi: 'down',
    cursor: 'ok',
    codebuddy: 'down',
    antigravity: 'down',
  });

  // Bundled Claude SDK and installed SDKs can use compatible providers without CLI login.
  assert.deepEqual(providerAgentIds(gwView, view, onlyCursorLoggedIn), ['claude', 'pi']);
  assert.deepEqual(providerAgentIds(oaView, view, onlyCursorLoggedIn), [
    'codex',
    'pi',
    'codebuddy',
  ]);
  assert.deepEqual(selectableAgentIds(view, onlyCursorLoggedIn), [
    'claude',
    'codex',
    'pi',
    'cursor',
    'codebuddy',
  ]);

  const initial = prefilled(view, onlyCursorLoggedIn);
  const state = createPickerState(initial, onlyCursorLoggedIn);
  state.apply(view, onlyCursorLoggedIn);
  assert.equal(state.problem(), undefined);
  assert.equal(
    state.rows.agent.client,
    'claude',
    'provider-backed Claude is not replaced by Cursor',
  );
  assert.equal(state.rows.agent.provider, 'gw');
  assert.equal(state.rows.agent.model, 'claude-sonnet-4-5');

  // When unconfigured and only Cursor is logged in alongside external providers:
  const blankConfig = makeConfig({ providers });
  await writeConfig(path, () => blankConfig);
  const unconfigured = await configView(path);
  const blank = createPickerState(prefilled(unconfigured, onlyCursorLoggedIn), onlyCursorLoggedIn);
  blank.apply(unconfigured, onlyCursorLoggedIn);
  assert.equal(blank.fallback(undefined).base.client, 'cursor');

  // Selecting the anthropic provider adapts the implicit fallback from Cursor to Claude.
  blank.rows.agent.provider = 'gw';
  blank.rows.agent.model = 'claude-sonnet-4-5';
  assert.equal(blank.fallback(undefined).base.client, 'claude');
  assert.equal(blank.problem(), undefined);
  const adaptedAnthropic = blank.value();
  assert.deepEqual(adaptedAnthropic, {
    agent: { provider: 'gw', model: 'claude-sonnet-4-5' },
    stages: {},
  });
  const resolvedAnthropic = resolveAgents(blankConfig, toOverrides(adaptedAnthropic));
  assert.equal(resolvedAnthropic.stages.label.client, 'claude');
  assert.equal(resolvedAnthropic.stages.label.provider, 'gw');

  // Selecting an openai-compatible provider adapts the implicit fallback to Codex and emits client: 'codex'.
  blank.rows.agent.provider = 'oa';
  blank.rows.agent.model = 'gpt-4o';
  assert.equal(blank.fallback(undefined).base.client, 'codex');
  assert.equal(blank.problem(), undefined);
  const adaptedOpenAi = blank.value();
  assert.deepEqual(adaptedOpenAi, {
    agent: { client: 'codex', provider: 'oa', model: 'gpt-4o' },
    stages: {},
  });
  const resolvedOpenAi = resolveAgents(blankConfig, toOverrides(adaptedOpenAi));
  assert.equal(resolvedOpenAi.stages.label.client, 'codex');
  assert.equal(resolvedOpenAi.stages.label.provider, 'oa');
  assert.equal(resolvedOpenAi.stages.label.model, 'gpt-4o');

  // Explicitly pairing Cursor with an external provider is rejected before submission.
  blank.rows.agent.client = 'cursor';
  assert.match(blank.problem()!, /Cursor cannot use provider “oa”/);

  // Left-to-right selection: picking Claude first (not logged in) reports that it needs a provider,
  // then picking gw + model clears the error cleanly.
  blank.rows.agent.client = 'claude';
  blank.rows.agent.provider = '';
  blank.rows.agent.model = '';
  assert.match(blank.problem()!, /Claude is not logged in; choose a provider/);
  blank.rows.agent.provider = 'gw';
  blank.rows.agent.model = 'claude-sonnet-4-5';
  assert.equal(blank.problem(), undefined);

  // Preferred runner follows protocol fit among ready runtimes.
  assert.equal(preferredRunnerFor(gwView, view, onlyCursorLoggedIn), 'claude');
  assert.equal(preferredRunnerFor(oaView, view, onlyCursorLoggedIn), 'codex');
  const noCodex = makeHealth({ codex: 'missing', codebuddy: 'down', pi: 'down' });
  assert.equal(preferredRunnerFor(oaView, view, noCodex), 'codebuddy');
});

test('overallStatus requires either a ready direct agent or a reachable provider with a compatible runner', () => {
  const providerOnlyWithoutRunners: HealthEntry[] = [
    { kind: 'agent', id: 'claude', state: 'missing', runtime: 'missing' },
    { kind: 'agent', id: 'codex', state: 'missing', runtime: 'missing' },
    { kind: 'agent', id: 'pi', state: 'missing', runtime: 'missing' },
    { kind: 'agent', id: 'codebuddy', state: 'missing', runtime: 'missing' },
    { kind: 'agent', id: 'cursor', state: 'down', runtime: 'ready' },
    { kind: 'provider', id: 'gw', state: 'ok' },
  ];
  assert.equal(overallStatus('open', providerOnlyWithoutRunners).light, 'warn');

  const providerWithRunner: HealthEntry[] = [
    { kind: 'agent', id: 'claude', state: 'missing', runtime: 'ready' },
    { kind: 'provider', id: 'gw', state: 'ok' },
  ];
  assert.equal(overallStatus('open', providerWithRunner).light, 'ok');

  const localConfigAgent: HealthEntry[] = [
    { kind: 'agent', id: 'codex', state: 'ok', runtime: 'ready', authSource: 'local-config' },
  ];
  assert.equal(overallStatus('open', localConfigAgent).light, 'ok');
});

test('installedAgentOptions hides missing agents and preferredLocalAgent skips uninstalled defaults', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tm-installed-opts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const view = await configView(join(dir, 'config.json'));
  const health = makeHealth({
    claude: 'missing',
    codex: 'ok',
    pi: 'down',
    cursor: 'down',
    codebuddy: 'down',
    antigravity: 'ok',
  });
  assert.deepEqual(
    installedAgentOptions(view, health).map((a) => a.id),
    ['codex', 'pi', 'cursor', 'codebuddy', 'antigravity'],
  );
  assert.equal(preferredLocalAgent(view, health), 'codex');

  const claudeReady = makeHealth({ claude: 'ok', codex: 'ok' });
  assert.equal(preferredLocalAgent(view, claudeReady), 'claude');
});

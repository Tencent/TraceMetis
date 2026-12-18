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
  agentPicker,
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
    { kind: 'provider', id: 'gw', state: 'ok', protocol: 'anthropic-compatible' },
  ];
  assert.equal(overallStatus('open', providerOnlyWithoutRunners).light, 'warn');

  // Claude's bundled SDK cannot run an openai-compatible provider when codex/codebuddy/pi are missing.
  const incompatibleProviderRunner: HealthEntry[] = [
    { kind: 'agent', id: 'claude', state: 'missing', runtime: 'ready' },
    { kind: 'agent', id: 'codex', state: 'missing', runtime: 'missing' },
    { kind: 'agent', id: 'pi', state: 'missing', runtime: 'missing' },
    { kind: 'agent', id: 'codebuddy', state: 'missing', runtime: 'missing' },
    { kind: 'provider', id: 'oa', state: 'ok', protocol: 'openai-compatible' },
  ];
  assert.equal(overallStatus('open', incompatibleProviderRunner).light, 'warn');

  const anthropicProviderWithClaude: HealthEntry[] = [
    { kind: 'agent', id: 'claude', state: 'missing', runtime: 'ready' },
    { kind: 'provider', id: 'gw', state: 'ok', protocol: 'anthropic-compatible' },
  ];
  assert.equal(overallStatus('open', anthropicProviderWithClaude).light, 'ok');

  const openaiProviderWithCodex: HealthEntry[] = [
    { kind: 'agent', id: 'codex', state: 'down', runtime: 'ready' },
    { kind: 'provider', id: 'oa', state: 'ok', protocol: 'openai-compatible' },
  ];
  assert.equal(overallStatus('open', openaiProviderWithCodex).light, 'ok');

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

test('start dialog can override a configured default provider back to a local agent login', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tm-picker-local-override-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const config = makeConfig({
    prefill: 'last',
    agent: { client: 'codex', provider: 'oa', model: 'gpt-4o' },
    providers: {
      oa: {
        protocol: 'openai-compatible',
        baseURL: 'https://oa.example/v1',
        apiKey: 'sk-oa',
      },
    },
  });
  await writeConfig(path, () => config);
  const view = await configView(path);
  const health = makeHealth({
    claude: 'missing',
    codex: 'down',
    pi: 'down',
    cursor: 'ok',
    codebuddy: 'down',
    antigravity: 'down',
  });

  const state = createPickerState(prefilled(view, health), health);
  state.apply(view, health);
  // Switching to local mode clears provider/model and sets ownLogin over the inherited provider.
  state.rows.agent.provider = '';
  state.rows.agent.model = '';
  state.rows.agent.ownLogin = true;
  state.rows.agent.client = '';

  assert.equal(state.fallback(undefined).base.client, 'cursor');
  assert.equal(state.problem(), undefined);
  const choices = state.value();
  assert.deepEqual(choices, {
    agent: { client: 'cursor', provider: '' },
    stages: {},
  });

  const resolved = resolveAgents(config, toOverrides(choices));
  assert.deepEqual(resolved.stages, {
    label: { client: 'cursor' },
    organize: { client: 'cursor' },
    name: { client: 'cursor' },
    present: { client: 'cursor' },
  });

  // Round-tripping through lastUsed preserves the local override.
  const reopened = prefilled({ ...view, lastUsed: choices }, health);
  assert.deepEqual(reopened, choices);
});

/** Minimal DOM harness to exercise real `agentPicker` / `agentTable` controls in Node tests. */
function installFakeDom(t: { after(fn: () => void): void }) {
  class FakeElement {
    readonly tagName: string;
    readonly childNodes: (FakeElement | { textContent: string })[] = [];
    readonly attrs = new Map<string, string>();
    readonly listeners = new Map<string, Set<(event: Event) => void>>();
    readonly classes = new Set<string>();
    readonly style = { maxHeight: '', top: '', bottom: '', left: '', setProperty: () => {} };
    value = '';
    placeholder = '';
    title = '';
    textContent = '';
    innerHTML = '';
    disabled = false;
    hidden = false;
    open = false;
    offsetWidth = 0;
    scrollHeight = 0;
    readonly classList = {
      add: (...names: string[]) => names.forEach((n) => this.classes.add(n)),
      remove: (...names: string[]) => names.forEach((n) => this.classes.delete(n)),
      toggle: (name: string, force?: boolean) => {
        const on = force ?? !this.classes.has(name);
        if (on) this.classes.add(name);
        else this.classes.delete(name);
        return on;
      },
      contains: (name: string) => this.classes.has(name),
    };
    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
    }
    appendChild(child: FakeElement | { textContent: string }) {
      this.childNodes.push(child);
      return child;
    }
    append(...nodes: (FakeElement | string)[]) {
      for (const n of nodes) this.appendChild(typeof n === 'string' ? { textContent: n } : n);
    }
    replaceChildren(...nodes: (FakeElement | string)[]) {
      this.childNodes.length = 0;
      this.append(...nodes);
    }
    get options(): FakeElement[] {
      return this.childNodes.filter(
        (n): n is FakeElement => n instanceof FakeElement && n.tagName === 'OPTION',
      );
    }
    setAttribute(name: string, value: string) {
      this.attrs.set(name, value);
      if (name === 'class') {
        this.classes.clear();
        for (const c of value.split(/\s+/).filter(Boolean)) this.classes.add(c);
      } else if (name === 'value') this.value = value;
      else if (name === 'title') this.title = value;
      else if (name === 'disabled') this.disabled = true;
      else if (name === 'hidden') this.hidden = true;
    }
    getAttribute(name: string) {
      return this.attrs.get(name) ?? null;
    }
    removeAttribute(name: string) {
      this.attrs.delete(name);
      if (name === 'title') this.title = '';
      else if (name === 'disabled') this.disabled = false;
      else if (name === 'hidden') this.hidden = false;
    }
    addEventListener(type: string, fn: (event: Event) => void) {
      const set = this.listeners.get(type) ?? new Set<(event: Event) => void>();
      set.add(fn);
      this.listeners.set(type, set);
    }
    removeEventListener(type: string, fn: (event: Event) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(event: Event) {
      for (const fn of this.listeners.get(event.type) ?? []) fn(event);
      return true;
    }
    click() {
      this.dispatchEvent(new Event('click'));
    }
    focus() {}
    scrollIntoView() {}
    getBoundingClientRect() {
      return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
    }
    querySelectorAll() {
      return [];
    }
    findAll(pred: (el: FakeElement) => boolean): FakeElement[] {
      const found: FakeElement[] = [];
      const walk = (el: FakeElement) => {
        if (pred(el)) found.push(el);
        for (const child of el.childNodes) if (child instanceof FakeElement) walk(child);
      };
      walk(this);
      return found;
    }
  }
  const overrides: Record<string, unknown> = {
    document: {
      createElement: (tag: string) => new FakeElement(tag),
      createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
      createTextNode: (text: string) => ({ textContent: text }),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    innerHeight: 800,
    innerWidth: 1200,
  };
  const globals = globalThis as Record<string, unknown>;
  const saved = Object.fromEntries(Object.keys(overrides).map((k) => [k, globals[k]]));
  for (const [key, value] of Object.entries(overrides))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globals[key];
      else Object.defineProperty(globalThis, key, { configurable: true, value });
    }
  });
  return { asElement: (node: unknown) => node as FakeElement };
}

function mockJsonFetch(t: { after(fn: () => void): void }, respond: (url: string) => unknown) {
  const savedFetch = globalThis.fetch;
  const inflight: Promise<Response>[] = [];
  globalThis.fetch = ((input: string | URL | Request) => {
    const res = Promise.resolve(
      new Response(JSON.stringify(respond(String(input))), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    inflight.push(res);
    return res;
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = savedFetch;
  });
  return async () => {
    await Promise.all(inflight.splice(0));
    await new Promise((resolve) => setImmediate(resolve));
  };
}

function codexProviderConfig(): UserConfig {
  return makeConfig({
    prefill: 'last',
    agent: { client: 'codex', provider: 'oa', model: 'tenant-model' },
    providers: {
      oa: {
        protocol: 'openai-compatible',
        baseURL: 'https://oa.example/v1',
        apiKey: 'sk-oa',
      },
    },
  });
}

test('editing model in Custom provider mode preserves the inherited provider binding', async (t) => {
  const { asElement } = installFakeDom(t);
  const flushFetch = mockJsonFetch(t, () => ({ models: ['tenant-model', 'other'] }));

  const dir = await mkdtemp(join(tmpdir(), 'tm-picker-custom-edit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const config = codexProviderConfig();
  await writeConfig(path, () => config);
  const view = {
    ...(await configView(path)),
    lastUsed: { agent: { client: 'codex' }, stages: {} },
  };
  const health = makeHealth({ codex: 'ok' });

  const picker = agentPicker(prefilled(view, health), () => {}, health);
  picker.show(view, health);

  const root = asElement(picker.element);
  const defaultFields = root.findAll((el) => el.classes.has('default-picker-block'))[0]!;
  const providerSelect = defaultFields
    .findAll((el) => el.tagName === 'SELECT')
    .find((el) => el.getAttribute('aria-label')?.startsWith('Provider'))!;
  const modelInput = defaultFields.findAll((el) => el.tagName === 'INPUT')[0]!;

  assert.equal(providerSelect.value, 'oa');

  // Edit only the model input without touching the provider selector.
  modelInput.value = 'other';
  modelInput.dispatchEvent(new Event('input'));

  assert.equal(providerSelect.value, 'oa');
  assert.equal(picker.problem(), undefined);
  const choices = picker.value();
  assert.deepEqual(choices, {
    agent: { client: 'codex', provider: 'oa', model: 'other' },
    stages: {},
  });

  const resolved = resolveAgents(config, toOverrides(choices));
  assert.equal(resolved.stages.label.client, 'codex');
  assert.equal(resolved.stages.label.provider, 'oa');
  assert.equal(resolved.stages.label.model, 'other');
  assert.equal(resolved.stages.label.service, 'oa');
  await flushFetch();
});

test('switching back to Local client mode derives placeholder and efforts from the local binding', async (t) => {
  const { asElement } = installFakeDom(t);
  const flushFetch = mockJsonFetch(t, (url) =>
    url.includes('/api/config/agent-models')
      ? {
          models: [
            {
              id: 'codex-local',
              isDefault: true,
              supportedEfforts: ['medium'],
              defaultEffort: 'medium',
            },
          ],
          defaultModel: 'codex-local',
          defaultEfforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          source: 'codex SDK',
        }
      : { models: ['tenant-model'] },
  );

  const dir = await mkdtemp(join(tmpdir(), 'tm-picker-local-switch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  await writeConfig(path, codexProviderConfig);
  const view = await configView(path);
  const health = makeHealth({ codex: 'ok' });

  const picker = agentPicker(prefilled(view, health), () => {}, health);
  picker.show(view, health);

  const root = asElement(picker.element);
  const modeButtons = root.findAll(
    (el) => el.tagName === 'BUTTON' && el.getAttribute('role') === 'radio',
  );
  // Switch from Custom provider mode back to Local client mode and wait for discovery.
  modeButtons[0]!.click();
  await flushFetch();

  const defaultFields = root.findAll((el) => el.classes.has('default-picker-block'))[0]!;
  const modelInput = defaultFields.findAll((el) => el.tagName === 'INPUT')[0]!;
  const effortSelect = defaultFields
    .findAll((el) => el.classes.has('effort-wrap'))[0]!
    .findAll((el) => el.tagName === 'SELECT')[0]!;

  assert.deepEqual(picker.value(), {
    agent: { client: 'codex', provider: '' },
    stages: {},
  });
  assert.doesNotMatch(modelInput.placeholder, /\boa\b|tenant-model/);
  assert.match(modelInput.placeholder, /codex-local/);
  assert.deepEqual(
    effortSelect.options.map((opt) => opt.value),
    ['', 'medium'],
  );
});

test('selecting a stage model from an inherited provider preserves the provider binding', async (t) => {
  const { asElement } = installFakeDom(t);
  const flushFetch = mockJsonFetch(t, (url) =>
    url.includes('/api/config/agent-models')
      ? {
          models: [{ id: 'local-model', isDefault: true }],
          defaultModel: 'local-model',
          source: 'codex SDK',
        }
      : { models: ['other'] },
  );

  const dir = await mkdtemp(join(tmpdir(), 'tm-picker-stage-pick-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const config = codexProviderConfig();
  await writeConfig(path, () => config);
  const view = await configView(path);
  const health = makeHealth({ codex: 'ok' });

  const picker = agentPicker(prefilled(view, health), () => {}, health);
  picker.show(view, health);
  await flushFetch();

  const root = asElement(picker.element);
  const labelRow = root
    .findAll((el) => el.classes.has('stage-custom-body'))[0]!
    .findAll((el) => el.classes.has('stage-row'))[0]!;
  const providerSelect = labelRow
    .findAll((el) => el.tagName === 'SELECT')
    .find((el) => el.getAttribute('aria-label')?.startsWith('Provider'))!;
  const modelInput = labelRow.findAll((el) => el.tagName === 'INPUT')[0]!;

  // Open the Label stage's combo list and pick `other` from the inherited provider's suggestions.
  modelInput.click();
  const options = labelRow
    .findAll((el) => el.classes.has('combo-list'))[0]!
    .findAll((el) => el.getAttribute('role') === 'option' && !el.classes.has('combo-action'));
  const optionLabels = options.map((li) => li.childNodes[0]?.textContent ?? '');
  assert.deepEqual(optionLabels, ['other']);

  options[0]!.dispatchEvent(new Event('mousedown'));

  assert.equal(providerSelect.value, 'oa');
  assert.equal(picker.problem(), undefined);
  const choices = picker.value();
  assert.deepEqual(choices.stages, {
    label: { provider: 'oa', model: 'other' },
  });

  const resolved = resolveAgents(config, toOverrides(choices));
  assert.equal(resolved.stages.label.client, 'codex');
  assert.equal(resolved.stages.label.provider, 'oa');
  assert.equal(resolved.stages.label.model, 'other');
  assert.equal(resolved.stages.label.service, 'oa');
  await flushFetch();
});

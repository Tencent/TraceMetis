import type {
  AgentModel,
  AgentModelsResult,
  AgentSetting,
  AnalysisStage,
  ConfigOption,
  ConfigView,
  DiscoverModelsResult,
  HealthEntry,
  ProviderInput,
  ProviderView,
} from '../shared/protocol.js';
import { api } from './api.js';
import { combo, type ComboAction, type ComboOption } from './combo.js';
import { h, replace, type Child } from './dom.js';
import { PROVIDER_RUNNERS } from './health-status.js';
import { icon } from './icons.js';
import { helpTip } from './tooltip.js';
import { num, t } from './i18n.js';
import { localOptions } from './options.js';

export { PROVIDER_RUNNERS };
export const STAGES: readonly AnalysisStage[] = ['label', 'organize', 'name', 'present'];

/** Default reasoning effort levels accepted by each client when discovery does not specify narrower ones. */
export const CLIENT_DEFAULT_EFFORTS: Readonly<Record<string, readonly string[]>> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  pi: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  cursor: [],
  codebuddy: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  antigravity: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
};

/** One row as typed; empty fields fall back to the row's defaults. */
export interface AgentRow {
  client: string;
  provider: string;
  model: string;
  effort: string;
  /** Overrides an inherited provider back to the agent's own login (`provider: ""`). */
  ownLogin?: boolean;
}

export interface AgentRows {
  agent: AgentRow;
  stages: Record<AnalysisStage, AgentRow>;
}

export type Field = 'client' | 'provider' | 'model' | 'effort';

/** What every row falls back to at last: Claude on its own login, its model and the pipeline's effort. */
export const BUILT_IN: Readonly<AgentRow> = {
  client: 'claude',
  provider: '',
  model: '',
  effort: '',
};

export const rowOf = (s: AgentSetting | undefined): AgentRow => ({
  client: s?.client ?? '',
  provider: s?.provider ?? '',
  model: s?.model ?? '',
  effort: s?.effort ?? '',
  ...(s?.provider === '' ? { ownLogin: true } : {}),
});

export const rowsOf = (agent: AgentSetting | undefined, stages: AgentRowsInput): AgentRows => ({
  agent: rowOf(agent),
  stages: Object.fromEntries(STAGES.map((s) => [s, rowOf(stages[s])])) as AgentRows['stages'],
});
type AgentRowsInput = Readonly<Partial<Record<AnalysisStage, AgentSetting>>>;

export function settingOf(r: AgentRow): AgentSetting {
  const client = r.client.trim();
  const provider = r.provider.trim();
  const model = r.model.trim();
  const effort = r.effort.trim();
  return {
    ...(client ? { client } : {}),
    ...(provider ? { provider } : r.ownLogin && !model ? { provider: '' } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

export const isEmpty = (r: AgentRow) => !Object.keys(settingOf(r)).length;

/**
 * The row's values over what it falls back to. A provider and model are taken together, as
 * the analysis does: a row that names either one does not inherit the other.
 */
export function resolveRow(row: AgentRow, base: Readonly<AgentRow>): AgentRow {
  const own = !!(row.ownLogin || row.provider || row.model.trim());
  const client = row.client || base.client;
  const inherits = !own && takesBinding(client, base);
  return {
    client,
    provider: own ? (row.ownLogin ? '' : row.provider) : inherits ? base.provider : '',
    model: own ? row.model.trim() : inherits ? base.model : '',
    effort: row.effort || base.effort,
  };
}

/**
 * Whether a row on `client` that names no provider or model takes those of `base`. A model on
 * an agent's own login is one of that agent's models, so another agent runs its own default.
 */
const takesBinding = (client: string, base: Readonly<AgentRow>) =>
  !!base.provider || client === base.client;

/** Problems of one row, by field. */
export function rowProblems(row: AgentRow, providers: readonly string[]) {
  const problems: Partial<Record<'provider' | 'model', string>> = {};
  if (row.provider && !providers.includes(row.provider))
    problems.provider = t('shell.table.chooseProvider');
  if (/[\r\n\0]/.test(row.model)) problems.model = t('shell.table.oneLine');
  else if (row.provider && !row.model.trim()) problems.model = t('shell.table.enterModel');
  return problems;
}

/** Problems of every row, keyed `agent.<field>` and `stage.<stage>.<field>`. */
export function tableProblems(rows: AgentRows, providers: readonly string[]) {
  const errors = new Map<string, string>();
  const add = (key: string, row: AgentRow) => {
    for (const [field, message] of Object.entries(rowProblems(row, providers)))
      errors.set(`${key}.${field}`, message);
  };
  add('agent', rows.agent);
  for (const s of STAGES) add(`stage.${s}`, rows.stages[s]);
  return errors;
}

/** The provider form a discovery sends for a saved provider; its key stays on the host. */
export function savedProviderInput(p: ProviderView): ProviderInput {
  return {
    name: p.name,
    previousName: p.name,
    ...(p.protocol ? { protocol: p.protocol } : {}),
    ...(p.baseURL ? { baseURL: p.baseURL } : {}),
    apiKey:
      p.apiKey.kind === 'env'
        ? { kind: 'env', name: p.apiKey.name }
        : p.apiKey.kind === 'stored'
          ? { kind: 'keep' }
          : { kind: 'none' },
  };
}

/** What a discovery found for a provider or a login; every row on it offers it. */
export interface Discovery {
  busy: boolean;
  found?: readonly ComboOption[];
  models?: readonly AgentModel[];
  defaultModel?: string;
  defaultEfforts?: readonly string[];
  source?: string;
  message?: string;
  failed?: boolean;
}

/** Where an agent's own login keeps its discovery; provider names cannot contain a colon. */
export const loginKey = (client: string) => `login:${client}`;

/**
 * Discoveries by provider name, or by `loginKey` for an agent's own login; `forget` drops a
 * provider's after it is edited.
 */
export function discoveries(input: (provider: string) => ProviderInput | undefined) {
  const known = new Map<string, Discovery>();
  /** Calls `done` once when the answer arrives, and before, to show the progress. */
  async function ask(
    key: string,
    asking: string,
    request: () => Promise<{
      readonly found: readonly ComboOption[];
      readonly models?: readonly AgentModel[];
      readonly defaultModel?: string;
      readonly defaultEfforts?: readonly string[];
      readonly source?: string;
    }>,
    done: () => void,
  ) {
    const prev = known.get(key);
    known.set(key, { ...(prev ?? {}), busy: true, failed: false, message: asking });
    done();
    try {
      const res = await request();
      known.set(key, {
        busy: false,
        found: res.found,
        ...(res.models ? { models: res.models } : {}),
        ...(res.defaultModel ? { defaultModel: res.defaultModel } : {}),
        ...(res.defaultEfforts ? { defaultEfforts: res.defaultEfforts } : {}),
        ...(res.source ? { source: res.source } : {}),
        message: t('shell.table.modelsFound', { n: num(res.found.length) }),
      });
    } catch (e) {
      known.set(key, {
        ...(prev ?? {}),
        busy: false,
        failed: true,
        message: (e as Error).message,
      });
    }
    done();
  }
  return {
    get: (key: string) => known.get(key),
    forget: (provider: string) => known.delete(provider),
    clear: () => known.clear(),
    async run(provider: string, done: () => void) {
      const form = input(provider);
      if (!form) return;
      await ask(
        provider,
        t('shell.table.askingProvider'),
        async () => {
          const found = (
            await api.post<DiscoverModelsResult>('/api/config/models', { provider: form })
          ).models;
          return { found, source: provider };
        },
        done,
      );
    },
    /** Asks the agent itself, so it can take a few seconds. */
    async runLogin(client: string, label: string, done: () => void, refresh = false) {
      await ask(
        loginKey(client),
        t('shell.table.askingAgent', { agent: label }),
        async () => {
          const res = await api.post<AgentModelsResult>('/api/config/agent-models', {
            client,
            ...(refresh ? { refresh: true } : {}),
          });
          return {
            found: res.models.map((m) => {
              const note = [m.name, m.isDefault && t('shell.table.default')]
                .filter(Boolean)
                .join(' · ');
              return note ? { value: m.id, note } : m.id;
            }),
            models: res.models,
            ...(res.defaultModel ? { defaultModel: res.defaultModel } : {}),
            ...(res.defaultEfforts ? { defaultEfforts: res.defaultEfforts } : {}),
            ...(res.source ? { source: res.source } : {}),
          };
        },
        done,
      );
    },
  };
}

export type Discoveries = ReturnType<typeof discoveries>;

/** What a row's empty fields mean. */
export interface Fallback {
  /** The values they resolve to. */
  readonly base: Readonly<AgentRow>;
  /** Names where they come from, such as `Default`; none means built-in defaults. */
  readonly from: (field: Field) => string | undefined;
}

export interface AgentTableOptions {
  readonly view: ConfigView;
  readonly rows: AgentRows;
  readonly providers: () => readonly string[];
  readonly health?: readonly HealthEntry[];
  readonly discoveries: Discoveries;
  readonly fallback: (stage: AnalysisStage | undefined) => Fallback;
  /** `rebuild` asks for a new table, after a change that alters its controls. */
  readonly changed: (rebuild: boolean) => void;
  /** Label of the row for every stage. */
  readonly defaultLabel?: string;
  /**
   * `dialog` gives the default row labelled fields of its own, shows the stage descriptions
   * and leaves the stage rows for the caller to place, without column heads.
   */
  readonly layout?: 'table' | 'dialog';
}

const optionLabel = (options: readonly ConfigOption[], id: string) =>
  options.find((o) => o.id === id)?.label ?? id;

const LOGGED_OUT_STATES: ReadonlySet<HealthEntry['state']> = new Set([
  'down',
  'missing',
  'installing',
  'signing-in',
]);

const MISSING_STATES: ReadonlySet<HealthEntry['state']> = new Set(['missing', 'installing']);

/** Agents installed on this computer (excludes missing/installing runtimes). */
export function installedAgentOptions(
  view: ConfigView,
  health: readonly HealthEntry[] | undefined,
): readonly ConfigOption[] {
  const entries = (health ?? []).filter((e) => e.kind === 'agent');
  if (!entries.length) return view.options.agents;
  const states = new Map(entries.map((e) => [e.id, e.state]));
  return view.options.agents.filter((a) => {
    const state = states.get(a.id);
    return !state || !MISSING_STATES.has(state);
  });
}

/** Best default local agent when no client is explicitly saved in settings. */
export function preferredLocalAgent(
  view: ConfigView,
  health: readonly HealthEntry[] | undefined,
): string {
  const entries = new Map((health ?? []).filter((e) => e.kind === 'agent').map((e) => [e.id, e]));
  if (!entries.size) return BUILT_IN.client;
  const builtInState = entries.get(BUILT_IN.client)?.state;
  if (!builtInState || builtInState === 'ok') return BUILT_IN.client;
  const firstOk = view.options.agents.find((a) => entries.get(a.id)?.state === 'ok');
  if (firstOk) return firstOk.id;
  if (!MISSING_STATES.has(builtInState)) return BUILT_IN.client;
  return installedAgentOptions(view, health)[0]?.id ?? BUILT_IN.client;
}

function compatibleRunnerOptions(
  providerName: string,
  view: ConfigView,
  health: readonly HealthEntry[] | undefined,
): readonly ConfigOption[] {
  const p = view.providers.find((item) => item.name === providerName);
  if (!p) return view.options.agents;
  const order = PROVIDER_RUNNERS[p.protocol || 'openai-compatible'] ?? [];
  const entries = new Map((health ?? []).filter((e) => e.kind === 'agent').map((e) => [e.id, e]));
  const available = view.options.agents.filter((a) => {
    if (!order.includes(a.id)) return false;
    const entry = entries.get(a.id);
    if (!entry) return true;
    if (entry.runtime === 'ready') return true;
    if (entry.runtime === 'missing' || entry.runtime === 'installing') return false;
    if (a.id === 'claude') return entry.state !== 'installing';
    return entry.state !== 'missing' && entry.state !== 'installing';
  });
  return [...available].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
}

function localAgentOptions(
  view: ConfigView,
  health: readonly HealthEntry[] | undefined,
): readonly ConfigOption[] {
  const entries = (health ?? []).filter((e) => e.kind === 'agent');
  if (!entries.length) return view.options.agents;
  const states = new Map(entries.map((e) => [e.id, e.state]));
  return view.options.agents.filter((a) => {
    const state = states.get(a.id);
    return !state || !LOGGED_OUT_STATES.has(state);
  });
}

function resolveEffortSpec(
  client: string,
  modelName: string,
  discovered: Discovery | undefined,
  providerMode: boolean,
):
  | { readonly kind: 'embedded' }
  | { readonly kind: 'unsupported' }
  | {
      readonly kind: 'select';
      readonly efforts: readonly string[];
      readonly defaultEffort?: string;
    } {
  const target = modelName.trim() || (!providerMode ? (discovered?.defaultModel ?? '') : '');
  const entry = !providerMode
    ? target
      ? discovered?.models?.find((m) => m.id === target)
      : discovered?.models?.find((m) => m.isDefault)
    : undefined;
  if (entry?.effortEmbedded) return { kind: 'embedded' };
  const efforts =
    !providerMode && entry?.supportedEfforts !== undefined
      ? entry.supportedEfforts
      : !providerMode && discovered?.defaultEfforts !== undefined
        ? discovered.defaultEfforts
        : (CLIENT_DEFAULT_EFFORTS[client] ?? []);
  if (!efforts.length) return { kind: 'unsupported' };
  return {
    kind: 'select',
    efforts,
    ...(!providerMode && entry?.defaultEffort ? { defaultEffort: entry.defaultEffort } : {}),
  };
}

/**
 * Agent, provider, model and effort for the default and each stage. Typing only refreshes
 * labels; `refresh` does the same after outside changes.
 */
export function agentTable(o: AgentTableOptions) {
  const view = { ...o.view, options: localOptions(o.view) };
  const dialog = o.layout === 'dialog';
  const refreshers: (() => void)[] = [];
  const agentLabel = (id: string) => optionLabel(view.options.agents, id);
  const effortLabel = (id: string) => optionLabel(view.options.efforts, id);
  const everyRow: readonly (readonly [AnalysisStage | undefined, AgentRow])[] = [
    [undefined, o.rows.agent],
    ...STAGES.map((s) => [s, o.rows.stages[s]] as const),
  ];
  /** The agent each row runs on, the default row first. */
  const agents = () => everyRow.map(([stage, row]) => row.client || o.fallback(stage).base.client);
  /** Asks a provider, or an agent's own login, for its models unless they are known. */
  const discover = (provider: string, agent: string, force = false) => {
    if (!provider && !agent) return;
    const known = o.discoveries.get(provider || loginKey(agent));
    if (known?.busy || (!force && (known?.found || known?.failed))) return;
    const done = () => o.changed(false);
    void (provider
      ? o.discoveries.run(provider, done)
      : o.discoveries.runLogin(agent, agentLabel(agent), done, force));
  };

  function row(stage: AnalysisStage | undefined): HTMLElement {
    const r = stage ? o.rows.stages[stage] : o.rows.agent;
    const where = stage ? (view.options.stages.find((s) => s.id === stage)?.label ?? stage) : '';
    const scope = stage ? t('shell.table.forStage', { stage: where }) : t('shell.table.forEvery');
    const isDefault = !stage;
    const resolvedInitial = resolveRow(r, o.fallback(stage).base);
    const defaultMode: 'local' | 'provider' = resolvedInitial.provider ? 'provider' : 'local';
    // The dialog shows a value that is not chosen here in grey and names its source in the title.
    const sources: Partial<Record<Field, string>> = {};
    const labelled = (field: Field, shown: string, own: string) => {
      const from = o.fallback(stage).from(field);
      if (!dialog) return from ? `${from} (${shown})` : own;
      sources[field] = from ? `${from} (${shown})` : own;
      return from ? shown.charAt(0).toUpperCase() + shown.slice(1) : own;
    };
    /** The open list also names the source, so the option differs from choosing that value. */
    const firstOption = (select: HTMLSelectElement, field: Field | undefined, text: string) => {
      const from = dialog && field && o.fallback(stage).from(field);
      replace(
        select.options[0]!,
        text,
        from &&
          h(
            'span',
            { class: 'option-source' },
            ` · ${from.charAt(0).toLowerCase()}${from.slice(1)}`,
          ),
      );
    };

    /** The agent that serves the row, whose own login is used when no provider is chosen. */
    const agentOf = () => r.client || o.fallback(stage).base.client;
    const providerOf = () => resolveRow(r, o.fallback(stage).base).provider;
    const discovered = () => {
      const effectiveProvider = providerOf();
      if (effectiveProvider) return o.discoveries.get(effectiveProvider);
      const agent = agentOf();
      return agent ? o.discoveries.get(loginKey(agent)) : undefined;
    };

    const syncEffortForModel = () => {
      const resolved = resolveRow(r, o.fallback(stage).base);
      const spec = resolveEffortSpec(
        resolved.client,
        resolved.model,
        discovered(),
        !!resolved.provider,
      );
      if (spec.kind === 'embedded' || spec.kind === 'unsupported') {
        if (r.effort) r.effort = '';
      } else if (r.effort && !spec.efforts.includes(r.effort)) {
        r.effort = '';
      }
    };

    const clientOptions = isDefault
      ? defaultMode === 'provider'
        ? compatibleRunnerOptions(resolvedInitial.provider, view, o.health)
        : dialog
          ? localAgentOptions(view, o.health)
          : installedAgentOptions(view, o.health)
      : r.provider
        ? compatibleRunnerOptions(r.provider, view, o.health)
        : dialog
          ? view.options.agents
          : installedAgentOptions(view, o.health);
    const listedClients =
      r.client && !clientOptions.some((a) => a.id === r.client)
        ? [
            ...clientOptions,
            view.options.agents.find((a) => a.id === r.client) ?? {
              id: r.client,
              label: r.client,
            },
          ]
        : clientOptions;
    const missingDefaultClient =
      !r.client &&
      !!resolvedInitial.client &&
      !listedClients.some((a) => a.id === resolvedInitial.client);
    const hasClientFallback =
      !!o.fallback(stage).from('client') || !listedClients.length || missingDefaultClient;

    const client = h('select', {
      'aria-label': t(
        isDefault && defaultMode === 'provider' ? 'shell.table.runnerFor' : 'shell.table.agentFor',
        { scope },
      ),
      onchange: () => {
        const before = agents();
        r.client = client.value;
        // A model on an agent's own login is one of that agent's models, here and in the rows
        // that follow this one's agent.
        agents().forEach((agent, i) => {
          const row = everyRow[i]![1];
          if (agent !== before[i] && !row.provider) row.model = '';
        });
        syncEffortForModel();
        o.changed(true);
        const now = resolveRow(r, o.fallback(stage).base);
        if (!now.provider) discover('', now.client);
      },
    });
    replace(
      client,
      ...(hasClientFallback ? [h('option', { value: '' })] : []),
      listedClients.map((a) => h('option', { value: a.id }, a.label)),
    );
    client.disabled = !listedClients.length;
    client.value = r.client
      ? r.client
      : hasClientFallback
        ? ''
        : listedClients.some((a) => a.id === resolvedInitial.client)
          ? resolvedInitial.client
          : (listedClients[0]?.id ?? '');

    const provider = h('select', {
      'aria-label': t('shell.table.providerFor', { scope }),
      onchange: () => {
        r.provider = provider.value;
        r.ownLogin = false;
        // Each provider, and each agent's own login, serves models of its own.
        r.model = '';
        if (r.provider) {
          const runners = compatibleRunnerOptions(r.provider, view, o.health);
          const current = r.client || o.fallback(stage).base.client;
          if (runners.length && !runners.some((a) => a.id === current)) {
            r.client = runners[0]!.id;
          }
        }
        syncEffortForModel();
        o.changed(true);
        discover(r.provider, agentOf());
      },
    });
    const names = o.providers();
    // A provider deleted since is not offered; the row shows the problem until it is changed.
    const listed = r.provider && !names.includes(r.provider) ? [...names, r.provider] : names;
    replace(
      provider,
      ...(isDefault && defaultMode === 'provider' ? [] : [h('option', { value: '' })]),
      listed.map((n) => h('option', { value: n }, n)),
    );
    provider.value =
      isDefault && defaultMode === 'provider' ? r.provider || resolvedInitial.provider : r.provider;

    const providerError = h('div', { class: 'field-error', hidden: true });
    const modelError = h('div', { class: 'field-error', hidden: true });
    const discovery = h('div', { class: 'discovery failed', hidden: true });

    const syncModelEdit = () => {
      const base = o.fallback(stage).base;
      const previousProvider = resolveRow(r, base).provider;
      r.model = model.value;
      if (isDefault && defaultMode === 'provider') {
        const activeProvider =
          r.provider || provider.value || resolvedInitial.provider || base.provider;
        if (r.model.trim() && activeProvider) {
          r.provider = activeProvider;
          r.ownLogin = false;
        }
      } else if (isDefault && defaultMode === 'local' && !r.model.trim() && base.provider) {
        r.ownLogin = true;
      } else if (!isDefault && r.model.trim() && !r.provider && previousProvider) {
        r.provider = previousProvider;
        r.ownLogin = false;
        provider.value = previousProvider;
      }
      syncEffortForModel();
    };

    const model = h('input', {
      type: 'text',
      value: r.model,
      spellcheck: 'false',
      autocomplete: 'off',
      'aria-label': t('shell.table.modelFor', { scope }),
      oninput: () => {
        syncModelEdit();
        o.changed(false);
      },
    });
    const refreshBtn = h(
      'button',
      {
        type: 'button',
        class: 'model-refresh',
        title: t('shell.table.refreshModels'),
        'aria-label': t('shell.table.refreshModels'),
        onclick: () => {
          const activeProvider = providerOf();
          const agent = agentOf();
          discover(activeProvider, agent, true);
        },
      },
      icon('refresh-cw'),
    );
    /** The list's own row asks for the models, says while it waits, then offers asking again. */
    const discoverAction = (found: Discovery | undefined): ComboAction | undefined => {
      const activeProvider = providerOf();
      const agent = agentOf();
      if (!activeProvider && !agent) return undefined;
      return {
        label: found?.busy
          ? t('shell.table.discovering')
          : found?.found
            ? t('shell.table.discoverAgain')
            : t('shell.table.discover'),
        title: activeProvider
          ? t('shell.table.discoverProvider', { provider: activeProvider })
          : t('shell.table.discoverLogin', { agent: agentLabel(agent) }),
        busy: !!found?.busy,
        run: () =>
          void (activeProvider
            ? o.discoveries.run(activeProvider, () => o.changed(false))
            : o.discoveries.runLogin(agent, agentLabel(agent), () => o.changed(false), true)),
      };
    };
    const found = discovered();
    const initialAction = discoverAction(found);
    const models = combo(model, found?.found ?? [], {
      fuzzy: true,
      openOnClick: true,
      below: [discovery, modelError],
      ...(initialAction ? { action: initialAction } : {}),
      clear: t('shell.table.clearModel'),
      onPick: () => {
        syncModelEdit();
        o.changed(false);
      },
    });
    const modelControl = h('div', { class: 'model-input-wrap' }, models.element, refreshBtn);

    const effort = h('select', {
      'aria-label': t('shell.table.effortFor', { scope }),
      onchange: () => {
        r.effort = effort.value;
        o.changed(false);
      },
    });
    const effortEmbeddedBadge = h(
      'div',
      {
        class: 'effort-embedded',
        title: t('shell.table.effortEmbeddedTitle'),
        hidden: true,
      },
      t('shell.table.effortEmbedded'),
    );
    const effortControl = h('div', { class: 'effort-wrap' }, effort, effortEmbeddedBadge);

    const switchDefaultMode = (targetMode: 'local' | 'provider') => {
      if (targetMode === defaultMode) return;
      if (targetMode === 'provider') {
        const availableProviders = o.providers();
        if (!availableProviders.length) return;
        const chosenProvider =
          r.provider || o.fallback(stage).base.provider || availableProviders[0]!;
        r.ownLogin = false;
        r.provider = chosenProvider;
        r.model = '';
        const runners = compatibleRunnerOptions(chosenProvider, view, o.health);
        const current = r.client || o.fallback(stage).base.client;
        if (runners.length && !runners.some((a) => a.id === current)) {
          r.client = runners[0]!.id;
        }
        syncEffortForModel();
        o.changed(true);
        discover(r.provider, agentOf());
      } else {
        r.provider = '';
        r.model = '';
        r.ownLogin = !!o.fallback(stage).base.provider;
        const localAgents = dialog
          ? localAgentOptions(view, o.health)
          : installedAgentOptions(view, o.health);
        const current = r.client || o.fallback(stage).base.client;
        if (r.client && !localAgents.some((a) => a.id === r.client)) {
          const preferred = preferredLocalAgent(view, o.health);
          r.client = dialog
            ? ''
            : localAgents.some((a) => a.id === preferred)
              ? preferred
              : (localAgents[0]?.id ?? '');
        } else if (!r.client && localAgents.length && !localAgents.some((a) => a.id === current)) {
          r.client = localAgents[0]!.id;
        }
        syncEffortForModel();
        o.changed(true);
        discover('', agentOf());
      }
    };

    /** Labels of the default row's fields in the dialog, saying when Settings decide. */
    const tags: Partial<Record<Field, HTMLElement>> =
      dialog && !stage
        ? { client: h('span'), provider: h('span'), model: h('span'), effort: h('span') }
        : {};
    refreshers.push(() => {
      const { base } = o.fallback(stage);
      const resolved = resolveRow(r, base);
      const now = discovered();
      const effectiveProvider = resolved.provider;
      const effectiveClient = resolved.client;
      models.update(now?.found ?? [], discoverAction(now));
      refreshBtn.disabled = !!now?.busy || (!effectiveProvider && !effectiveClient);
      refreshBtn.classList.toggle('spinning', !!now?.busy);
      refreshBtn.title = now?.source
        ? t('shell.table.refreshModelsFrom', { source: now.source })
        : t('shell.table.refreshModels');
      discovery.textContent = now?.failed ? (now.message ?? '') : '';
      discovery.hidden = !now?.failed;
      if (hasClientFallback) {
        if (!base.client || !listedClients.length)
          firstOption(client, undefined, t('shell.table.noLoggedInAgent'));
        else
          firstOption(
            client,
            'client',
            labelled('client', agentLabel(base.client), agentLabel(base.client)),
          );
      } else if (!r.client) {
        client.value = listedClients.some((a) => a.id === base.client)
          ? base.client
          : (listedClients[0]?.id ?? '');
      }
      const ownModel = !!r.model.trim();
      // Without a provider or model of its own the row takes those it falls back to, unless
      // they are another agent's own login; choosing no provider clears the model.
      const inherits = takesBinding(effectiveClient, base);
      const inheritsBinding = !r.ownLogin && !r.provider && !ownModel && inherits;
      if (!(isDefault && defaultMode === 'provider')) {
        if (r.ownLogin || (!r.provider && ownModel) || !inherits)
          firstOption(provider, undefined, t('shell.table.ownLogin'));
        else
          firstOption(
            provider,
            'provider',
            labelled(
              'provider',
              base.provider || t('shell.table.ownLoginLower'),
              t('shell.table.ownLogin'),
            ),
          );
      }
      const nativeDefaultModel = !effectiveProvider ? now?.defaultModel : undefined;
      const nativePlaceholder = nativeDefaultModel
        ? t('shell.table.defaultModelNamed', { model: nativeDefaultModel })
        : t('shell.table.defaultModel');
      model.placeholder = r.provider
        ? t('shell.table.modelName')
        : inheritsBinding
          ? labelled(
              'model',
              [
                resolved.provider,
                resolved.model || nativeDefaultModel || t('shell.table.defaultModelLower'),
              ]
                .filter(Boolean)
                .join(' · '),
              nativePlaceholder,
            )
          : nativePlaceholder;

      const spec = resolveEffortSpec(effectiveClient, resolved.model, now, !!effectiveProvider);
      if (spec.kind === 'embedded') {
        effort.hidden = true;
        effortEmbeddedBadge.hidden = false;
      } else {
        effort.hidden = false;
        effortEmbeddedBadge.hidden = true;
        if (spec.kind === 'unsupported') {
          effort.disabled = true;
          replace(effort, h('option', { value: '' }, t('shell.table.effortUnsupported')));
          effort.value = '';
        } else {
          effort.disabled = false;
          const listedEfforts =
            r.effort && !spec.efforts.includes(r.effort)
              ? [...spec.efforts, r.effort]
              : spec.efforts;
          replace(
            effort,
            h('option', { value: '' }),
            listedEfforts.map((id) =>
              h(
                'option',
                { value: id },
                spec.defaultEffort === id
                  ? `${effortLabel(id)} · ${t('shell.table.default')}`
                  : effortLabel(id),
              ),
            ),
          );
          effort.value = r.effort;
          const defaultLabel = base.effort
            ? effortLabel(base.effort).toLowerCase()
            : spec.defaultEffort
              ? t('shell.table.effortDefault', { effort: effortLabel(spec.defaultEffort) })
              : t('shell.table.pipelineDecidesLower');
          firstOption(
            effort,
            'effort',
            labelled(
              'effort',
              defaultLabel,
              spec.defaultEffort
                ? t('shell.table.effortDefault', { effort: effortLabel(spec.defaultEffort) })
                : t('shell.table.pipelineDecides'),
            ),
          );
        }
      }
      if (dialog) {
        const inherited: Record<Field, boolean> = {
          client: !r.client,
          provider: inheritsBinding,
          model: inheritsBinding,
          effort: !r.effort,
        };
        const controls: Record<Field, HTMLElement> = { client, provider, model, effort };
        for (const field of Object.keys(controls) as Field[]) {
          const hasSource = !!o.fallback(stage).from(field);
          controls[field].classList.toggle('inherit', inherited[field]);
          if (inherited[field] && hasSource && sources[field])
            controls[field].title = sources[field];
          else controls[field].removeAttribute('title');
          const tag = tags[field];
          if (tag)
            tag.textContent = inherited[field] && hasSource ? t('shell.table.asInSettings') : '';
        }
      }
      const problems = rowProblems(r, o.providers());
      providerError.textContent = problems.provider ?? '';
      providerError.hidden = !problems.provider;
      modelError.textContent = problems.model ?? '';
      modelError.hidden = !problems.model;
    });

    const description = stage
      ? (view.options.stages.find((s) => s.id === stage)?.description ?? '')
      : t('shell.table.everyStage');

    const buildModeBar = () => {
      const hasProviders = o.providers().length > 0;
      return h(
        'div',
        { class: 'mode-bar' },
        h('span', { class: 'mode-label' }, t('shell.table.modeLabel')),
        h(
          'div',
          { class: 'seg small', role: 'radiogroup', 'aria-label': t('shell.table.modeLabel') },
          h(
            'button',
            {
              type: 'button',
              role: 'radio',
              class: defaultMode === 'local' ? 'on' : '',
              'aria-checked': String(defaultMode === 'local'),
              onclick: () => switchDefaultMode('local'),
            },
            t('shell.table.modeLocal'),
          ),
          h(
            'button',
            {
              type: 'button',
              role: 'radio',
              class: defaultMode === 'provider' ? 'on' : '',
              'aria-checked': String(defaultMode === 'provider'),
              disabled: !hasProviders && defaultMode !== 'provider',
              title: !hasProviders ? t('shell.table.noProviders') : undefined,
              onclick: () => switchDefaultMode('provider'),
            },
            t('shell.table.modeProvider'),
          ),
        ),
      );
    };

    /** Each field's control and the messages about it. */
    const defaultCells: [string, HTMLElement, Field, Child[]][] =
      defaultMode === 'provider'
        ? [
            [t('shell.table.provider'), provider, 'provider', [providerError]],
            [t('shell.table.runner'), client, 'client', []],
            [t('shell.table.model'), modelControl, 'model', [discovery, modelError]],
            [t('shell.table.effort'), effortControl, 'effort', []],
          ]
        : [
            [t('shell.table.agent'), client, 'client', []],
            [t('shell.table.model'), modelControl, 'model', [discovery, modelError]],
            [t('shell.table.effort'), effortControl, 'effort', []],
          ];
    const stageCells: [string, HTMLElement, Field, Child[]][] = [
      [t('shell.table.agent'), client, 'client', []],
      [t('shell.table.provider'), provider, 'provider', [providerError]],
      [t('shell.table.model'), modelControl, 'model', [discovery, modelError]],
      [t('shell.table.effort'), effortControl, 'effort', []],
    ];

    const cellClass = (field: Field) => (field === 'model' ? 'model-cell' : undefined);
    // The cards share a height, so their messages go below them instead of stretching every card.
    if (dialog && !stage)
      return h(
        'div',
        { class: 'default-picker-block' },
        buildModeBar(),
        h(
          'div',
          { class: `field-row mode-${defaultMode}` },
          defaultCells.map(([label, control, field, notes]) =>
            h(
              'div',
              { class: 'field-slot' },
              h(
                'div',
                { class: field === 'model' ? 'field-card model-cell' : 'field-card' },
                h('span', { class: 'field-label' }, label, tags[field]),
                control,
              ),
              h('div', { class: 'field-notes' }, notes),
            ),
          ),
        ),
      );
    if (!dialog && !stage)
      return h(
        'div',
        { class: 'default-settings-card' },
        h(
          'div',
          { class: 'default-settings-head' },
          h('b', null, o.defaultLabel ?? t('shell.table.defaultRow'), helpTip(description)),
          buildModeBar(),
        ),
        h(
          'div',
          { class: `field-row mode-${defaultMode}` },
          defaultCells.map(([label, control, field, notes]) =>
            h(
              'div',
              { class: 'field-slot' },
              h(
                'div',
                { class: field === 'model' ? 'field-card model-cell' : 'field-card' },
                h('span', { class: 'field-label' }, label),
                control,
              ),
              h('div', { class: 'field-notes' }, notes),
            ),
          ),
        ),
      );
    return h(
      'div',
      { class: `stage-row${stage ? '' : ' default-row'}` },
      h(
        'div',
        { class: 'stage-name' },
        dialog
          ? [h('b', null, where), h('span', null, description)]
          : h(
              'b',
              null,
              stage ? where : (o.defaultLabel ?? t('shell.table.defaultRow')),
              helpTip(description),
            ),
      ),
      stageCells.map(([, control, field, notes]) =>
        notes.length ? h('div', { class: cellClass(field) }, control, notes) : control,
      ),
    );
  }

  const defaultRow = row(undefined);
  const stageRows = STAGES.map((s) => row(s));
  const element = dialog
    ? defaultRow
    : h(
        'div',
        { class: 'agent-config-stack' },
        defaultRow,
        h(
          'div',
          { class: 'stage-table agent-table' },
          h(
            'div',
            { class: 'stage-row head-row' },
            h('span', null, t('shell.table.stage')),
            h('span', null, t('shell.table.agent')),
            h('span', null, t('shell.table.provider')),
            h('span', null, t('shell.table.model')),
            h('span', null, t('shell.table.effort')),
          ),
          stageRows,
        ),
      );
  const refresh = () => refreshers.forEach((r) => r());
  refresh();
  // Automatically discover models for the active default target when not yet cached.
  const initialDefault = resolveRow(o.rows.agent, o.fallback(undefined).base);
  discover(initialDefault.provider, initialDefault.client);
  return { element, stageRows, refresh };
}

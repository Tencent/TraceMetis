import type {
  AgentChoices,
  AgentSetting,
  AnalysisStage,
  ConfigView,
  HealthEntry,
  ProviderView,
} from '../../shared/protocol.js';
import {
  BUILT_IN,
  PROVIDER_RUNNERS,
  STAGES,
  agentTable,
  discoveries,
  isEmpty,
  resolveRow,
  rowOf,
  rowsOf,
  savedProviderInput,
  settingOf,
  tableProblems,
  type AgentRow,
  type AgentRows,
  type Fallback,
  type Field,
} from '../agent-table.js';
import { h, replace } from '../dom.js';
import { icon } from '../icons.js';
import { num, t, tp } from '../i18n.js';

const LOGGED_OUT: ReadonlySet<HealthEntry['state']> = new Set([
  'down',
  'missing',
  'installing',
  'signing-in',
]);

/**
 * Agents not known to be logged out on their own accounts; every agent before health is checked,
 * and agents whose check is still running or inconclusive.
 */
export function loggedInAgentIds(
  view: ConfigView,
  health: readonly HealthEntry[] = [],
): readonly string[] {
  const agentEntries = health.filter((e) => e.kind === 'agent');
  if (!agentEntries.length) return view.options.agents.map((a) => a.id);
  const states = new Map(agentEntries.map((e) => [e.id, e.state]));
  return view.options.agents
    .filter((a) => {
      const state = states.get(a.id);
      return !state || !LOGGED_OUT.has(state);
    })
    .map((a) => a.id);
}

/** Agents installed and compatible with `provider`, even without their own login. */
export function providerAgentIds(
  provider: ProviderView | undefined,
  view: ConfigView,
  health: readonly HealthEntry[] = [],
): readonly string[] {
  if (!provider) return [];
  const compatible = new Set(PROVIDER_RUNNERS[provider.protocol || 'openai-compatible'] ?? []);
  const entries = new Map(health.filter((e) => e.kind === 'agent').map((e) => [e.id, e]));
  return view.options.agents
    .filter((a) => {
      if (!compatible.has(a.id)) return false;
      const entry = entries.get(a.id);
      if (entry?.runtime === 'ready') return true;
      if (entry?.runtime === 'missing' || entry?.runtime === 'installing') return false;
      const state = entry?.state;
      // Claude's Agent SDK ships with TraceMetis even when the global `claude` CLI is absent.
      if (a.id === 'claude') return state !== 'installing';
      return state !== 'missing' && state !== 'installing';
    })
    .map((a) => a.id);
}

/** Preferred compatible runner for `provider`, ordered by protocol fit. */
export function preferredRunnerFor(
  provider: ProviderView | undefined,
  view: ConfigView,
  health: readonly HealthEntry[] = [],
): string {
  if (!provider) return '';
  const allowed = new Set(providerAgentIds(provider, view, health));
  const order = PROVIDER_RUNNERS[provider.protocol || 'openai-compatible'] ?? [];
  return order.find((id) => allowed.has(id)) ?? [...allowed][0] ?? '';
}

/** Agents the picker offers: those usable on their own login, or with a configured provider. */
export function selectableAgentIds(
  view: ConfigView,
  health: readonly HealthEntry[] = [],
): readonly string[] {
  const allowed = new Set(loggedInAgentIds(view, health));
  for (const p of view.providers)
    for (const id of providerAgentIds(p, view, health)) allowed.add(id);
  return view.options.agents.filter((a) => allowed.has(a.id)).map((a) => a.id);
}

function allowedForProvider(
  providerName: string,
  view: ConfigView,
  health: readonly HealthEntry[],
): ReadonlySet<string> {
  if (!providerName) return new Set(loggedInAgentIds(view, health));
  const p = view.providers.find((x) => x.name === providerName);
  // Keep unknown/deleted providers intact so tableProblems reports the provider error.
  if (!p) return new Set(view.options.agents.map((a) => a.id));
  return new Set(providerAgentIds(p, view, health));
}

function cleanSetting(
  s: AgentSetting | undefined,
  inheritedClient: string,
  inheritedProvider: string,
  view: ConfigView,
  health: readonly HealthEntry[],
): AgentSetting {
  if (!s) return {};
  const ownModel = !!s.model?.trim();
  const explicitLocal = s.provider === '' && !!inheritedProvider;
  const client = s.client || inheritedClient;
  const inheritsBinding =
    !explicitLocal &&
    !s.provider &&
    !ownModel &&
    (!!inheritedProvider || client === inheritedClient);
  const effectiveProvider = explicitLocal
    ? ''
    : s.provider || (inheritsBinding ? inheritedProvider : '');
  const allowed = allowedForProvider(effectiveProvider, view, health);
  const keepClient = !s.client || allowed.has(s.client);
  const keepModel = !!s.provider || (ownModel && allowed.has(client));
  return {
    ...(keepClient && s.client ? { client: s.client } : {}),
    ...(s.provider ? { provider: s.provider } : explicitLocal && !ownModel ? { provider: '' } : {}),
    ...(keepModel && s.model ? { model: s.model } : {}),
    ...(s.effort ? { effort: s.effort } : {}),
  };
}

/** The start dialog's choices, prefilled as the settings ask: the last start, or the settings. */
export function prefilled(view: ConfigView, health: readonly HealthEntry[] = []): AgentChoices {
  const last = (view.prefill ?? 'last') === 'last' ? view.lastUsed : undefined;
  const chosen = last ?? { agent: view.agent, stages: view.stages };
  const rawViewDefault = resolveRow(rowOf(view.agent), BUILT_IN);
  const agentBase = last ? rawViewDefault : BUILT_IN;
  return {
    agent: cleanSetting(chosen.agent, agentBase.client, agentBase.provider, view, health),
    stages: Object.fromEntries(
      STAGES.flatMap((s) => {
        const rawViewStage = resolveRow(rowOf(view.stages[s]), rawViewDefault);
        const stageBase = last ? resolveRow(rowOf(chosen.agent), rawViewStage) : rawViewDefault;
        const cleaned = cleanSetting(
          chosen.stages[s],
          stageBase.client,
          stageBase.provider,
          view,
          health,
        );
        return Object.keys(cleaned).length ? [[s, cleaned]] : [];
      }),
    ),
  };
}

/** Pure state, fallback resolution, validation and serialization for `agentPicker`. */
export function createPickerState(
  initial: AgentChoices,
  initialHealth: readonly HealthEntry[] = [],
) {
  let view: ConfigView | undefined;
  let health: readonly HealthEntry[] = initialHealth;
  const rows: AgentRows = rowsOf(initial.agent, initial.stages);
  const providers = () => view?.providers.map((p) => p.name) ?? [];

  const preferredClientFor = (providerName: string): string => {
    if (!view) return '';
    if (providerName) {
      const list = [...allowedForProvider(providerName, view, health)];
      if (view.agent.client && list.includes(view.agent.client)) return view.agent.client;
      if (list.includes(BUILT_IN.client)) return BUILT_IN.client;
      return list[0] ?? '';
    }
    const list = loggedInAgentIds(view, health);
    const set = new Set(list);
    if (view.agent.client && set.has(view.agent.client)) return view.agent.client;
    const ok = new Set(
      health.filter((e) => e.kind === 'agent' && e.state === 'ok').map((e) => e.id),
    );
    if (ok.has(BUILT_IN.client)) return BUILT_IN.client;
    const firstOk = list.find((id) => ok.has(id));
    if (firstOk) return firstOk;
    if (set.has(BUILT_IN.client)) return BUILT_IN.client;
    return list[0] ?? '';
  };

  const savedDefault = (): AgentRow => {
    const cleaned = cleanSetting(view!.agent, BUILT_IN.client, '', view!, health);
    return resolveRow(rowOf(cleaned), {
      ...BUILT_IN,
      client: preferredClientFor(cleaned.provider ?? ''),
    });
  };

  const adaptBaseForRow = (row: AgentRow, base: AgentRow) => {
    const effectiveProvider = resolveRow(row, base).provider;
    const rowAllowed = allowedForProvider(effectiveProvider, view!, health);
    if (base.client && rowAllowed.has(base.client)) return { base, replacedClient: false };
    return {
      base: { ...base, client: preferredClientFor(effectiveProvider) },
      replacedClient: true,
    };
  };

  const fallback = (stage: AnalysisStage | undefined): Fallback => {
    if (!stage) {
      const configuredClient = view!.agent.client || BUILT_IN.client;
      const { base, replacedClient } = adaptBaseForRow(rows.agent, savedDefault());
      return {
        base,
        from: (field) =>
          field === 'client' && (replacedClient || !base.client || base.client !== configuredClient)
            ? undefined
            : t('shell.picker.asInSettings'),
      };
    }
    const rawViewDefault = resolveRow(rowOf(view!.agent), BUILT_IN);
    const cleanedStage = cleanSetting(
      view!.stages[stage],
      rawViewDefault.client,
      rawViewDefault.provider,
      view!,
      health,
    );
    const saved = resolveRow(rowOf(cleanedStage), savedDefault());
    const d = rows.agent;
    const { base, replacedClient } = adaptBaseForRow(rows.stages[stage], resolveRow(d, saved));
    const own = (field: Field) =>
      field === 'provider' || field === 'model'
        ? !!(d.ownLogin || d.provider || d.model.trim())
        : !!d[field];
    const configuredStageClient =
      d.client || view!.stages[stage]?.client || view!.agent.client || BUILT_IN.client;
    return {
      base,
      from: (field) => {
        if (
          field === 'client' &&
          (!base.client ||
            (replacedClient && !d.client) ||
            (!d.client && base.client !== configuredStageClient))
        )
          return undefined;
        return t(own(field) ? 'shell.picker.sameAsAbove' : 'shell.picker.asInSettings');
      },
    };
  };

  const everyRow = (): readonly (readonly [AnalysisStage | undefined, AgentRow])[] => [
    [undefined, rows.agent],
    ...STAGES.map((s) => [s, rows.stages[s]] as const),
  ];

  const effectiveAgents = () =>
    everyRow().map(([stage, row]) => row.client || fallback(stage).base.client);

  function rowProblem(resolved: AgentRow): string | undefined {
    if (!view) return undefined;
    const agentLabel = (id: string) => view!.options.agents.find((a) => a.id === id)?.label ?? id;
    if (!resolved.provider) {
      const own = allowedForProvider('', view, health);
      if (!resolved.client || !own.has(resolved.client))
        return resolved.client
          ? t('shell.table.agentNeedsProvider', { agent: agentLabel(resolved.client) })
          : t('shell.table.noLoggedInAgent');
      return undefined;
    }
    const compat = allowedForProvider(resolved.provider, view, health);
    if (!resolved.client || !compat.has(resolved.client))
      return resolved.client
        ? t('shell.table.incompatibleProvider', {
            agent: agentLabel(resolved.client),
            provider: resolved.provider,
          })
        : t('shell.table.noLoggedInAgent');
    return undefined;
  }

  return {
    rows,
    providers,
    fallback,
    filteredView(): ConfigView | undefined {
      if (!view) return undefined;
      const selectable = new Set(selectableAgentIds(view, health));
      return {
        ...view,
        options: {
          ...view.options,
          agents: view.options.agents.filter((a) => selectable.has(a.id)),
        },
      };
    },
    apply(next: ConfigView, nextHealth?: readonly HealthEntry[]) {
      const before = view ? effectiveAgents() : undefined;
      view = next;
      if (nextHealth !== undefined) health = nextHealth;
      const selectable = new Set(selectableAgentIds(view, health));
      for (const [, row] of everyRow()) {
        if (row.client && !selectable.has(row.client)) {
          row.client = '';
          if (!row.provider) row.model = '';
        }
      }
      if (before) {
        effectiveAgents().forEach((agent, i) => {
          const row = everyRow()[i]![1];
          if (agent !== before[i] && !row.provider) row.model = '';
        });
      }
    },
    hasStageProblem(): boolean {
      if ([...tableProblems(rows, providers()).keys()].some((k) => k.startsWith('stage.')))
        return true;
      if (!view) return false;
      const defaultProblem = rowProblem(resolveRow(rows.agent, fallback(undefined).base));
      if (defaultProblem) return false;
      return STAGES.some((s) => !!rowProblem(resolveRow(rows.stages[s], fallback(s).base)));
    },
    problem(): string | undefined {
      const tableError = [...tableProblems(rows, providers()).values()][0];
      if (tableError) return tableError;
      if (!view) return undefined;
      const defaultProblem = rowProblem(resolveRow(rows.agent, fallback(undefined).base));
      if (defaultProblem) return defaultProblem;
      for (const s of STAGES) {
        const p = rowProblem(resolveRow(rows.stages[s], fallback(s).base));
        if (p) return p;
      }
      return undefined;
    },
    value(): AgentChoices {
      const effectiveDefaultClient =
        rows.agent.client || (view ? fallback(undefined).base.client : '');
      const configuredDefaultClient = view?.agent.client || BUILT_IN.client;
      const agentRow: AgentRow = {
        ...rows.agent,
        client:
          rows.agent.client ||
          (effectiveDefaultClient && effectiveDefaultClient !== configuredDefaultClient
            ? effectiveDefaultClient
            : ''),
      };
      return {
        agent: settingOf(agentRow),
        stages: Object.fromEntries(
          STAGES.flatMap((s) => {
            const effectiveStageClient =
              rows.stages[s].client || (view ? fallback(s).base.client : '');
            const serverStageClient =
              agentRow.client || view?.stages[s]?.client || view?.agent.client || BUILT_IN.client;
            const stageRow =
              !rows.stages[s].client &&
              effectiveStageClient &&
              effectiveStageClient !== serverStageClient
                ? { ...rows.stages[s], client: effectiveStageClient }
                : rows.stages[s];
            return isEmpty(stageRow) ? [] : [[s, settingOf(stageRow)]];
          }),
        ),
      };
    },
  };
}

/**
 * Agent, provider, model and effort for every stage, and for each stage below them in a
 * collapsed part. An empty choice keeps what the settings say, and its label names that.
 * `changed` runs after every edit.
 */
export function agentPicker(
  initial: AgentChoices,
  changed: () => void = () => {},
  initialHealth: readonly HealthEntry[] = [],
) {
  let view: ConfigView | undefined;
  const picker = createPickerState(initial, initialHealth);
  const fields = h('div', { class: 'agent-fields' });
  const stages = h('div', { class: 'stage-custom-body' });
  const summary = h('span', { class: 'muted' });
  const custom = h(
    'details',
    { class: 'stage-custom' },
    h(
      'summary',
      null,
      icon('chevron-right'),
      h('b', null, t('shell.picker.customize')),
      h('span', { class: 'grow' }),
      summary,
    ),
    stages,
  );
  const element = h('div', { class: 'agent-picker' }, fields, custom);
  const found = discoveries((name) => {
    const p = view?.providers.find((x) => x.name === name);
    return p && savedProviderInput(p);
  });

  const update = () => {
    const own = STAGES.filter((s) => !isEmpty(picker.rows.stages[s])).length;
    summary.textContent = !own
      ? t('shell.picker.allStages', { n: num(STAGES.length) })
      : tp('shell.picker.ownOne', 'shell.picker.own', own);
    // A stage's problem would otherwise hide in the collapsed part.
    if (picker.hasStageProblem()) custom.open = true;
  };

  let table: ReturnType<typeof agentTable> | undefined;
  let currentHealth: readonly HealthEntry[] = initialHealth;
  function render() {
    const filtered = picker.filteredView();
    if (!filtered) return;
    table = agentTable({
      view: filtered,
      rows: picker.rows,
      providers: picker.providers,
      health: currentHealth,
      discoveries: found,
      fallback: picker.fallback,
      layout: 'dialog',
      changed: (rebuild) => {
        if (rebuild) render();
        else table?.refresh();
        update();
        changed();
      },
    });
    replace(fields, table.element);
    replace(stages, table.stageRows);
    update();
  }

  return {
    element,
    /** New settings keep the choices; a provider deleted since shows as a problem. */
    show(next: ConfigView, nextHealth?: readonly HealthEntry[]) {
      view = next;
      if (nextHealth !== undefined) currentHealth = nextHealth;
      picker.apply(next, nextHealth);
      render();
    },
    /** The first problem of the choices, if any. */
    problem: () => picker.problem(),
    value: () => picker.value(),
  };
}

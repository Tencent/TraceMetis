import type {
  AgentChoices,
  AgentSetting,
  AnalysisStage,
  ConfigView,
  HealthEntry,
} from '../../shared/protocol.js';
import {
  BUILT_IN,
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
  type Fallback,
  type Field,
} from '../agent-table.js';
import { h, replace } from '../dom.js';
import { icon } from '../icons.js';
import { num, t, tp } from '../i18n.js';

/** Agents known to be logged in; all agents when health has not been checked. */
export function loggedInAgentIds(
  view: ConfigView,
  health: readonly HealthEntry[] = [],
): readonly string[] {
  const agentEntries = health.filter((e) => e.kind === 'agent');
  if (!agentEntries.length) return view.options.agents.map((a) => a.id);
  const ok = new Set(agentEntries.filter((e) => e.state === 'ok').map((e) => e.id));
  return view.options.agents.filter((a) => ok.has(a.id)).map((a) => a.id);
}

function sanitizeSetting(s: AgentSetting | undefined, allowed: ReadonlySet<string>): AgentSetting {
  if (!s) return {};
  if (!s.client || allowed.has(s.client)) return s;
  return {
    ...(s.provider ? { provider: s.provider } : {}),
    ...(s.provider && s.model ? { model: s.model } : {}),
    ...(s.effort ? { effort: s.effort } : {}),
  };
}

function sanitizeRow(row: AgentRow, allowed: ReadonlySet<string>) {
  if (row.client && !allowed.has(row.client)) {
    row.client = '';
    if (!row.provider) row.model = '';
  }
}

/** The start dialog's choices, prefilled as the settings ask: the last start, or the settings. */
export function prefilled(view: ConfigView, health: readonly HealthEntry[] = []): AgentChoices {
  const allowed = new Set(loggedInAgentIds(view, health));
  const last = (view.prefill ?? 'last') === 'last' ? view.lastUsed : undefined;
  const chosen = last ?? { agent: view.agent, stages: view.stages };
  return {
    agent: sanitizeSetting(chosen.agent, allowed),
    stages: Object.fromEntries(
      STAGES.flatMap((s) => {
        const cleaned = sanitizeSetting(chosen.stages[s], allowed);
        return Object.keys(cleaned).length ? [[s, cleaned]] : [];
      }),
    ),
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
  let health: readonly HealthEntry[] = initialHealth;
  const state = rowsOf(initial.agent, initial.stages);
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
  const providers = () => view?.providers.map((p) => p.name) ?? [];
  const allowedIds = () => (view ? loggedInAgentIds(view, health) : []);
  const allowed = () => new Set(allowedIds());

  const defaultClient = () => {
    const list = allowedIds();
    const set = new Set(list);
    if (view?.agent.client && set.has(view.agent.client)) return view.agent.client;
    return list[0] ?? '';
  };

  const savedDefault = () =>
    resolveRow(rowOf(sanitizeSetting(view!.agent, allowed())), {
      ...BUILT_IN,
      client: defaultClient(),
    });

  const fallback = (stage: AnalysisStage | undefined): Fallback => {
    const set = allowed();
    if (!stage) {
      const configuredClient = view!.agent.client || BUILT_IN.client;
      return {
        base: savedDefault(),
        from: (field) =>
          field === 'client' && !set.has(configuredClient)
            ? undefined
            : t('shell.picker.asInSettings'),
      };
    }
    const saved = resolveRow(rowOf(sanitizeSetting(view!.stages[stage], set)), savedDefault());
    const d = state.agent;
    const own = (field: Field) =>
      field === 'provider' || field === 'model' ? !!(d.provider || d.model.trim()) : !!d[field];
    return {
      base: resolveRow(d, saved),
      from: (field) => t(own(field) ? 'shell.picker.sameAsAbove' : 'shell.picker.asInSettings'),
    };
  };

  const update = () => {
    const own = STAGES.filter((s) => !isEmpty(state.stages[s])).length;
    summary.textContent = !own
      ? t('shell.picker.allStages', { n: num(STAGES.length) })
      : tp('shell.picker.ownOne', 'shell.picker.own', own);
    // A stage's problem would otherwise hide in the collapsed part.
    if ([...tableProblems(state, providers()).keys()].some((k) => k.startsWith('stage.')))
      custom.open = true;
  };

  let table: ReturnType<typeof agentTable> | undefined;
  function render() {
    if (!view) return;
    const set = allowed();
    sanitizeRow(state.agent, set);
    for (const s of STAGES) sanitizeRow(state.stages[s], set);
    table = agentTable({
      view: {
        ...view,
        options: {
          ...view.options,
          agents: view.options.agents.filter((a) => set.has(a.id)),
        },
      },
      rows: state,
      providers,
      discoveries: found,
      fallback,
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
      if (nextHealth !== undefined) health = nextHealth;
      render();
    },
    /** The first problem of the choices, if any. */
    problem(): string | undefined {
      if (view && !allowed().size) return t('shell.table.noLoggedInAgent');
      return [...tableProblems(state, providers()).values()][0];
    },
    value(): AgentChoices {
      const set = allowed();
      const effectiveDefaultClient = state.agent.client || (view ? savedDefault().client : '');
      const configuredDefaultClient = view?.agent.client || BUILT_IN.client;
      const agentRow: AgentRow = {
        ...state.agent,
        client:
          state.agent.client ||
          (effectiveDefaultClient && effectiveDefaultClient !== configuredDefaultClient
            ? effectiveDefaultClient
            : ''),
      };
      return {
        agent: settingOf(agentRow),
        stages: Object.fromEntries(
          STAGES.flatMap((s) => {
            const configuredStageClient = view?.stages[s]?.client;
            const stageRow =
              configuredStageClient && !set.has(configuredStageClient) && !state.stages[s].client
                ? { ...state.stages[s], client: fallback(s).base.client }
                : state.stages[s];
            return isEmpty(stageRow) ? [] : [[s, settingOf(stageRow)]];
          }),
        ),
      };
    },
  };
}

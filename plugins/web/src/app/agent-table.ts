import type {
  AgentModelsResult,
  AgentSetting,
  AnalysisStage,
  ConfigOption,
  ConfigView,
  DiscoverModelsResult,
  ProviderInput,
  ProviderView,
} from '../shared/protocol.js';
import { api } from './api.js';
import { combo, type ComboAction, type ComboOption } from './combo.js';
import { h, replace, type Child } from './dom.js';
import { helpTip } from './tooltip.js';
import { num, t } from './i18n.js';
import { localOptions } from './options.js';

export const STAGES: readonly AnalysisStage[] = ['label', 'organize', 'name', 'present'];

/** One row as typed; empty fields fall back to the row's defaults. */
export interface AgentRow {
  client: string;
  provider: string;
  model: string;
  effort: string;
}

export interface AgentRows {
  agent: AgentRow;
  stages: Record<AnalysisStage, AgentRow>;
}

export type Field = keyof AgentRow;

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
    ...(provider ? { provider } : {}),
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
  const own = !!(row.provider || row.model.trim());
  const client = row.client || base.client;
  const inherits = !own && takesBinding(client, base);
  return {
    client,
    provider: own ? row.provider : inherits ? base.provider : '',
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
    request: () => Promise<readonly ComboOption[]>,
    done: () => void,
  ) {
    known.set(key, { busy: true, message: asking });
    done();
    try {
      const found = await request();
      known.set(key, {
        busy: false,
        found,
        message: t('shell.table.modelsFound', { n: num(found.length) }),
      });
    } catch (e) {
      known.set(key, { busy: false, failed: true, message: (e as Error).message });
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
        async () =>
          (await api.post<DiscoverModelsResult>('/api/config/models', { provider: form })).models,
        done,
      );
    },
    /** Asks the agent itself, so it can take a few seconds. */
    async runLogin(client: string, label: string, done: () => void) {
      await ask(
        loginKey(client),
        t('shell.table.askingAgent', { agent: label }),
        async () =>
          (await api.post<AgentModelsResult>('/api/config/agent-models', { client })).models.map(
            (m) => {
              const note = [m.name, m.isDefault && t('shell.table.default')]
                .filter(Boolean)
                .join(' · ');
              return note ? { value: m.id, note } : m.id;
            },
          ),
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

/**
 * Agent, provider, model and effort for the default and each stage. Typing only refreshes
 * labels; `refresh` does the same after outside changes.
 */
export function agentTable(o: AgentTableOptions) {
  const view = { ...o.view, options: localOptions(o.view) };
  const dialog = o.layout === 'dialog';
  const refreshers: (() => void)[] = [];
  const agentLabel = (id: string) => optionLabel(view.options.agents, id);
  const effortLabel = (id: string) => optionLabel(view.options.efforts, id).toLowerCase();
  const everyRow: readonly (readonly [AnalysisStage | undefined, AgentRow])[] = [
    [undefined, o.rows.agent],
    ...STAGES.map((s) => [s, o.rows.stages[s]] as const),
  ];
  /** The agent each row runs on, the default row first. */
  const agents = () => everyRow.map(([stage, row]) => row.client || o.fallback(stage).base.client);
  /** Asks a provider, or an agent's own login, for its models unless they are known. */
  const discover = (provider: string, agent: string) => {
    if (!provider && !agent) return;
    const known = o.discoveries.get(provider || loginKey(agent));
    if (known?.busy || known?.found) return;
    const done = () => o.changed(false);
    void (provider
      ? o.discoveries.run(provider, done)
      : o.discoveries.runLogin(agent, agentLabel(agent), done));
  };

  function row(stage: AnalysisStage | undefined): HTMLElement {
    const r = stage ? o.rows.stages[stage] : o.rows.agent;
    const where = stage ? (view.options.stages.find((s) => s.id === stage)?.label ?? stage) : '';
    const scope = stage ? t('shell.table.forStage', { stage: where }) : t('shell.table.forEvery');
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

    const client = h('select', {
      'aria-label': t('shell.table.agentFor', { scope }),
      onchange: () => {
        const before = agents();
        r.client = client.value;
        // A model on an agent's own login is one of that agent's models, here and in the rows
        // that follow this one's agent.
        agents().forEach((agent, i) => {
          const row = everyRow[i]![1];
          if (agent !== before[i] && !row.provider) row.model = '';
        });
        o.changed(true);
        const now = resolveRow(r, o.fallback(stage).base);
        if (!now.provider) discover('', now.client);
      },
    });
    replace(
      client,
      h('option', { value: '' }),
      view.options.agents.map((a) => h('option', { value: a.id }, a.label)),
    );
    client.value = r.client;

    const provider = h('select', {
      'aria-label': t('shell.table.providerFor', { scope }),
      onchange: () => {
        r.provider = provider.value;
        // Each provider, and each agent's own login, serves models of its own.
        r.model = '';
        o.changed(true);
        discover(r.provider, agentOf());
      },
    });
    const names = o.providers();
    // A provider deleted since is not offered; the row shows the problem until it is changed.
    const listed = r.provider && !names.includes(r.provider) ? [...names, r.provider] : names;
    replace(
      provider,
      h('option', { value: '' }),
      listed.map((n) => h('option', { value: n }, n)),
    );
    provider.value = r.provider;

    const providerError = h('div', { class: 'field-error', hidden: true });
    const modelError = h('div', { class: 'field-error', hidden: true });
    const discovery = h('div', { class: 'discovery failed', hidden: true });

    /** The agent that serves the row, whose own login is used when no provider is chosen. */
    const agentOf = () => r.client || o.fallback(stage).base.client;
    const discovered = () => {
      if (r.provider) return o.discoveries.get(r.provider);
      const agent = agentOf();
      return agent ? o.discoveries.get(loginKey(agent)) : undefined;
    };
    const model = h('input', {
      type: 'text',
      value: r.model,
      spellcheck: 'false',
      autocomplete: 'off',
      'aria-label': t('shell.table.modelFor', { scope }),
      oninput: () => {
        r.model = model.value;
        o.changed(false);
      },
    });
    /** The list's own row asks for the models, says while it waits, then offers asking again. */
    const discoverAction = (found: Discovery | undefined): ComboAction | undefined => {
      const agent = agentOf();
      if (!r.provider && !agent) return undefined;
      return {
        label: found?.busy
          ? t('shell.table.discovering')
          : found?.found
            ? t('shell.table.discoverAgain')
            : t('shell.table.discover'),
        title: r.provider
          ? t('shell.table.discoverProvider', { provider: r.provider })
          : t('shell.table.discoverLogin', { agent: agentLabel(agent) }),
        busy: !!found?.busy,
        run: () =>
          void (r.provider
            ? o.discoveries.run(r.provider, () => o.changed(false))
            : o.discoveries.runLogin(agent, agentLabel(agent), () => o.changed(false))),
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
    });

    const effort = h('select', {
      'aria-label': t('shell.table.effortFor', { scope }),
      onchange: () => {
        r.effort = effort.value;
        o.changed(false);
      },
    });
    replace(
      effort,
      h('option', { value: '' }),
      view.options.efforts.map((e) => h('option', { value: e.id }, e.label)),
    );
    effort.value = r.effort;

    /** Labels of the default row's fields in the dialog, saying when Settings decide. */
    const tags: Partial<Record<Field, HTMLElement>> =
      dialog && !stage
        ? { client: h('span'), provider: h('span'), model: h('span'), effort: h('span') }
        : {};
    refreshers.push(() => {
      const { base } = o.fallback(stage);
      const now = discovered();
      models.update(now?.found ?? [], discoverAction(now));
      discovery.textContent = now?.failed ? (now.message ?? '') : '';
      discovery.hidden = !now?.failed;
      if (!base.client) firstOption(client, undefined, t('shell.table.noLoggedInAgent'));
      else
        firstOption(
          client,
          'client',
          labelled('client', agentLabel(base.client), agentLabel(base.client)),
        );
      const ownModel = !!r.model.trim();
      // Without a provider or model of its own the row takes those it falls back to, unless
      // they are another agent's own login; choosing no provider clears the model.
      const inherits = takesBinding(r.client || base.client, base);
      if ((!r.provider && ownModel) || !inherits)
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
      model.placeholder = r.provider
        ? t('shell.table.modelName')
        : inherits
          ? labelled(
              'model',
              [base.provider, base.model || t('shell.table.defaultModelLower')]
                .filter(Boolean)
                .join(' · '),
              t('shell.table.defaultModel'),
            )
          : t('shell.table.defaultModel');
      firstOption(
        effort,
        'effort',
        labelled(
          'effort',
          base.effort ? effortLabel(base.effort) : t('shell.table.pipelineDecidesLower'),
          t('shell.table.pipelineDecides'),
        ),
      );
      if (dialog) {
        const inherited: Record<Field, boolean> = {
          client: !r.client,
          provider: !r.provider && !ownModel && inherits,
          model: !r.provider && !ownModel && inherits,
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
    /** Each field's control and the messages about it. */
    const cells: [string, HTMLElement, Field, Child[]][] = [
      [t('shell.table.agent'), client, 'client', []],
      [t('shell.table.provider'), provider, 'provider', [providerError]],
      [t('shell.table.model'), models.element, 'model', [discovery, modelError]],
      [t('shell.table.effort'), effort, 'effort', []],
    ];
    const cellClass = (field: Field) => (field === 'model' ? 'model-cell' : undefined);
    // The cards share a height, so their messages go below them instead of stretching every card.
    if (dialog && !stage)
      return h(
        'div',
        { class: 'field-row' },
        cells.map(([label, control, field, notes]) =>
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
      cells.map(([, control, field, notes]) =>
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
        defaultRow,
        stageRows,
      );
  const refresh = () => refreshers.forEach((r) => r());
  refresh();
  return { element, stageRows, refresh };
}

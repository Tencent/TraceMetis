import {
  AGENT_FORMATS,
  AGENT_NAMES,
  type AgentFormat,
  type BudgetField,
  type BudgetName,
  type Budgets,
  type Concurrency,
  type ConcurrencyName,
  type ConfigInput,
  type ConfigOption,
  type ConfigView,
  type ScanRange,
  type ServiceState,
} from '../../shared/protocol.js';
import {
  BUILT_IN,
  STAGES,
  agentTable,
  discoveries,
  isEmpty,
  preferredLocalAgent,
  resolveRow,
  rowOf,
  rowsOf,
  savedProviderInput,
  settingOf,
  tableProblems,
  type AgentRow,
  type AgentRows,
} from '../agent-table.js';
import { api } from '../api.js';
import type { AppContext } from '../app.js';
import { h, modal, replace, toast, type Child } from '../dom.js';
import { localized, t, uiLanguage, uiLocale } from '../i18n.js';
import { icon } from '../icons.js';
import { FORMAT_LOGOS, logo } from '../logos.js';
import { helpTip } from '../tooltip.js';
import { openCleanUp } from './clean-up.js';
import { providerTiles } from './providers.js';
import { openSources } from './sources.js';
import { LANGUAGE_OPTIONS } from './start.js';

/** The default and stage rows are the agents table's. Providers save on their own. */
interface Draft extends AgentRows {
  /** Empty means `last`, the default. */
  prefill: string;
  /** Empty follows the interface language, else English. */
  language: string;
  /** Empty means `none`, the default. */
  details: string;
  /** The fields each budget has, as typed; empty means the default. */
  budgets: Record<BudgetName, Partial<Record<BudgetField, string>>>;
  /** As typed; empty means the default. */
  concurrency: Record<ConcurrencyName, string>;
  /** Days and actions as typed, empty for the default; the agents a scan reads. */
  scan: { days: string; moreActionsThan: string; agents: AgentFormat[] };
}

const rowsIn = (d: AgentRows): AgentRow[] => [d.agent, ...STAGES.map((s) => d.stages[s])];

/** Rows on provider `from` move to `to`; without `to` they fall back to the default. */
function retarget(d: AgentRows, from: string, to: string) {
  for (const row of rowsIn(d))
    if (row.provider === from) {
      row.provider = to;
      if (!to) row.model = '';
    }
}

const PREFILL_OPTIONS: readonly ConfigOption[] = localized(() => [
  {
    id: 'last',
    label: t('settings.prefill.last'),
    description: t('settings.prefill.last.help'),
  },
  {
    id: 'settings',
    label: t('settings.prefill.settings'),
    description: t('settings.prefill.settings.help'),
  },
]);
const DETAIL_OPTIONS: readonly ConfigOption[] = localized(() => [
  {
    id: 'none',
    label: t('settings.details.none'),
    description: t('settings.details.none.help'),
  },
  {
    id: 'all',
    label: t('settings.details.all'),
    description: t('settings.details.all.help'),
  },
]);
const BUDGET_NAMES: readonly BudgetName[] = ['goals', 'presentation'];
type BudgetTableField = 'maxModelCalls' | 'maxInputTokens' | 'maxOutputTokens' | 'maxRepairRounds';
const BUDGET_TABLE_FIELDS: readonly BudgetTableField[] = [
  'maxModelCalls',
  'maxInputTokens',
  'maxOutputTokens',
  'maxRepairRounds',
];
const BUDGET_FIELDS: readonly BudgetField[] = [
  ...BUDGET_TABLE_FIELDS,
  'maxCallOutputTokens',
  'retryOutputTokens',
];
const BUDGET_ROWS: Record<BudgetName, { label: string; description: string }> = localized(() => ({
  goals: {
    label: t('settings.budget.goals'),
    description: t('settings.budget.goals.help'),
  },
  presentation: {
    label: t('settings.budget.presentation'),
    description: t('settings.budget.presentation.help'),
  },
}));
const BUDGET_COLUMNS: Record<BudgetTableField, string> = localized(() => ({
  maxModelCalls: t('settings.budget.maxModelCalls'),
  maxInputTokens: t('settings.budget.maxInputTokens'),
  maxOutputTokens: t('settings.budget.maxOutputTokens'),
  maxRepairRounds: t('settings.budget.maxRepairRounds'),
}));
const CONCURRENCY_NAMES: readonly ConcurrencyName[] = ['scan', 'analyses', 'details'];
const CONCURRENCY_FIELDS: Record<ConcurrencyName, { label: string; help: string }> = localized(
  () => ({
    scan: {
      label: t('settings.concurrency.scan'),
      help: t('settings.concurrency.scan.help'),
    },
    analyses: {
      label: t('settings.concurrency.analyses'),
      help: t('settings.concurrency.analyses.help'),
    },
    details: {
      label: t('settings.concurrency.details'),
      help: t('settings.concurrency.details.help'),
    },
  }),
);
/** The problem keys each section's fields report, so its link can show a problem. */
const SECTION_ERRORS: Record<string, readonly string[]> = {
  'settings-general': ['concurrency.', 'scan.'],
  'settings-agents': ['agent.', 'stage.'],
  'settings-budgets': ['budget.'],
};

function budgetDraft(view: ConfigView): Draft['budgets'] {
  return Object.fromEntries(
    BUDGET_NAMES.map((b) => [
      b,
      Object.fromEntries(
        BUDGET_FIELDS.filter((f) => view.options.budgets[b]?.[f] !== undefined).map((f) => {
          const value = view.budgets[b]?.[f];
          return [f, value === undefined ? '' : String(value)];
        }),
      ),
    ]),
  ) as Draft['budgets'];
}

function budgetsOf(draft: Draft): Budgets {
  return Object.fromEntries(
    BUDGET_NAMES.flatMap((b) => {
      const set = Object.entries(draft.budgets[b])
        .filter(([, v]) => v.trim())
        .map(([f, v]) => [f, Number(v.trim())] as const);
      return set.length ? [[b, Object.fromEntries(set)]] : [];
    }),
  );
}

function draftOf(view: ConfigView): Draft {
  return {
    prefill: view.prefill ?? '',
    language: view.language ?? '',
    details: view.details ?? '',
    ...rowsOf(view.agent, view.stages),
    budgets: budgetDraft(view),
    concurrency: Object.fromEntries(
      CONCURRENCY_NAMES.map((c) => [c, String(view.concurrency[c] ?? '')]),
    ) as Draft['concurrency'],
    scan: {
      days: String(view.scan.days ?? ''),
      moreActionsThan: String(view.scan.moreActionsThan ?? ''),
      agents: AGENT_FORMATS.filter((f) => !view.scan.agents || view.scan.agents.includes(f)),
    },
  };
}

/** Every agent is the default, which the file leaves out. */
function scanOf(draft: Draft): ScanRange {
  const { days, moreActionsThan, agents } = draft.scan;
  return {
    ...(days.trim() ? { days: Number(days.trim()) } : {}),
    ...(moreActionsThan.trim() ? { moreActionsThan: Number(moreActionsThan.trim()) } : {}),
    ...(agents.length < AGENT_FORMATS.length ? { agents } : {}),
  };
}

function concurrencyOf(draft: Draft): Concurrency {
  return Object.fromEntries(
    CONCURRENCY_NAMES.flatMap((c) => {
      const text = draft.concurrency[c].trim();
      return text ? [[c, Number(text)]] : [];
    }),
  );
}

/** The draft over the saved providers, whose keys stay as stored. */
function inputOf(draft: Draft, view: ConfigView): ConfigInput {
  const prefill = draft.prefill === 'last' || draft.prefill === 'settings' ? draft.prefill : '';
  const language = draft.language === 'en' || draft.language === 'zh' ? draft.language : '';
  const details = draft.details === 'all' || draft.details === 'none' ? draft.details : '';
  return {
    ...(prefill ? { prefill } : {}),
    ...(language ? { language } : {}),
    ...(details ? { details } : {}),
    agent: settingOf(draft.agent),
    stages: Object.fromEntries(
      STAGES.flatMap((s) => (isEmpty(draft.stages[s]) ? [] : [[s, settingOf(draft.stages[s])]])),
    ),
    providers: view.providers.map(savedProviderInput),
    budgets: budgetsOf(draft),
    concurrency: concurrencyOf(draft),
    scan: scanOf(draft),
  };
}

function effectiveCallOutput(draft: Draft, view: ConfigView): number {
  const fallback = view.options.budgets.presentation?.maxCallOutputTokens ?? 8000;
  const value = (draft.budgets.presentation.maxCallOutputTokens ?? '').trim();
  const { min, max } = view.options.outputTokenRange;
  return /^\d+$/.test(value) && +value >= min && +value <= max ? Number(value) : fallback;
}

function problems(
  draft: Draft,
  providers: readonly string[],
  view: ConfigView,
): Map<string, string> {
  const errors = tableProblems(draft, providers);
  for (const c of CONCURRENCY_NAMES) {
    const most = view.options.concurrency.max[c];
    const text = draft.concurrency[c].trim();
    if (text && (!/^\d+$/.test(text) || +text < 1 || +text > most))
      errors.set('concurrency.' + c, t('settings.error.range', { most }));
  }
  const { days, moreActionsThan, agents } = draft.scan;
  const most = view.options.scan.maxDays;
  if (days.trim() && (!/^\d+$/.test(days.trim()) || +days < 1 || +days > most))
    errors.set('scan.days', t('settings.error.range', { most }));
  const fewest = moreActionsThan.trim();
  if (fewest && (!/^\d+$/.test(fewest) || !Number.isSafeInteger(Number(fewest))))
    errors.set('scan.moreActionsThan', t('settings.error.atLeast', { least: 0 }));
  if (!agents.length) errors.set('scan.agents', t('settings.error.oneAgent'));
  const { min: outputMin, max: outputMax } = view.options.outputTokenRange;
  const callOutput = effectiveCallOutput(draft, view);
  for (const b of BUDGET_NAMES)
    for (const [f, value] of Object.entries(draft.budgets[b])) {
      const text = value.trim();
      if (!text) continue;
      if (f === 'maxCallOutputTokens' || f === 'retryOutputTokens') {
        const least = f === 'retryOutputTokens' ? callOutput : outputMin;
        if (
          !/^\d+$/.test(text) ||
          !Number.isSafeInteger(Number(text)) ||
          +text < least ||
          +text > outputMax
        )
          errors.set(
            `budget.${b}.${f}`,
            t('settings.error.between', {
              least: least.toLocaleString(uiLocale()),
              most: outputMax.toLocaleString(uiLocale()),
            }),
          );
        continue;
      }
      const least = f === 'maxRepairRounds' ? 0 : 1;
      if (text && (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || +text < least))
        errors.set(`budget.${b}.${f}`, t('settings.error.atLeast', { least }));
    }
  return errors;
}

/**
 * `look` holds the saved theme and interface language: saving keeps them, and the page header
 * changes them.
 */
function preview(
  draft: Draft,
  view: ConfigView,
  look: Pick<ServiceState, 'theme' | 'uiLanguage'>,
): string {
  const input = inputOf(draft, view);
  const out: Record<string, unknown> = {};
  if (input.prefill) out.prefill = input.prefill;
  if (input.language) out.language = input.language;
  if (input.details) out.details = input.details;
  if (look.theme !== 'auto') out.theme = look.theme;
  if (look.uiLanguage) out.uiLanguage = look.uiLanguage;
  if (input.concurrency && Object.keys(input.concurrency).length)
    out.concurrency = input.concurrency;
  const scan = { ...input.scan, ...(view.scan.sources ? { sources: view.scan.sources } : {}) };
  if (Object.keys(scan).length) out.scan = scan;
  if (Object.keys(input.agent).length) out.agent = input.agent;
  if (Object.keys(input.stages).length) out.stages = input.stages;
  if (view.providers.length)
    out.providers = Object.fromEntries(
      view.providers.map((p) => [
        p.name,
        {
          ...(p.protocol ? { protocol: p.protocol } : {}),
          ...(p.baseURL ? { baseURL: p.baseURL } : {}),
          ...(p.apiKey.kind === 'env'
            ? { apiKey: { env: p.apiKey.name } }
            : p.apiKey.kind === 'none'
              ? {}
              : { apiKey: t('settings.preview.storedSecret') }),
        },
      ]),
    );
  if (input.budgets && Object.keys(input.budgets).length) out.budgets = input.budgets;
  return JSON.stringify(out, null, 2);
}

/** A string, with the colon after it when it is a key, or a number, `true`, `false` or `null`. */
const JSON_TOKEN = /("(?:[^"\\]|\\.)*")(\s*:)?|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g;

/** JSON text with its keys, strings and other values in spans the stylesheet colors. */
function highlighted(json: string): Child[] {
  const parts: Child[] = [];
  let at = 0;
  for (const match of json.matchAll(JSON_TOKEN)) {
    const [token, string, colon] = match;
    parts.push(
      json.slice(at, match.index),
      string
        ? [h('span', { class: colon ? 'json-key' : 'json-string' }, string), colon]
        : h('span', { class: 'json-literal' }, token),
    );
    at = match.index + token.length;
  }
  parts.push(json.slice(at));
  return parts;
}

const isDefault = (d: Draft) =>
  !d.prefill &&
  !d.language &&
  !d.details &&
  rowsIn(d).every(isEmpty) &&
  BUDGET_NAMES.every((b) => Object.values(d.budgets[b]).every((v) => !v.trim())) &&
  CONCURRENCY_NAMES.every((c) => !d.concurrency[c].trim()) &&
  !d.scan.days.trim() &&
  !d.scan.moreActionsThan.trim() &&
  d.scan.agents.length === AGENT_FORMATS.length;

/** How long after the last edit a valid change is saved. */
const SAVE_DELAY = 500;

/** The settings already open, so a second request only scrolls them. */
let shown: ((section?: string) => void) | undefined;

/**
 * Settings in a dialog over the page: how much runs at once, what new analyses propose, the
 * agents of each stage, the providers and the budgets. `section` is the id of the section to
 * show first.
 */
export function openSettings(ctx: AppContext, section?: string) {
  if (shown) return shown(section);
  let view: ConfigView | undefined;
  let draft: Draft | undefined;
  /** The draft of the file as last loaded or saved. */
  let saved = '';
  let saving = false;
  /** The draft the last save failed on, which is not tried again until it changes. */
  let failure: { draft: string; message: string } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const providerNames = () => view?.providers.map((p) => p.name) ?? [];
  /** Kept out of the draft, so a discovery never marks it changed. */
  const found = discoveries((name) => {
    const p = view?.providers.find((x) => x.name === name);
    return p && savedProviderInput(p);
  });
  const body = h('div', { class: 'settings' }, h('p', { class: 'muted' }, t('settings.loading')));
  const banner = h('div', { class: 'banner', hidden: true }, t('settings.noFile'));
  /** What the file reports wrong outside the providers, which `update` keeps current. */
  const issues = h('div');
  let issuesShown = '';
  const status = h('span', { class: 'save-status', role: 'status' });
  const pathNote = h('span', { class: 'muted small path-note' });
  const retry = h(
    'button',
    {
      class: 'button quiet',
      hidden: true,
      title: t('settings.retry.title'),
      onclick: () => {
        failure = undefined;
        void persist();
      },
    },
    t('settings.retry'),
  );
  function restoreDefaults() {
    if (!draft) return;
    for (const c of CONCURRENCY_NAMES) draft.concurrency[c] = '';
    draft.scan = { days: '', moreActionsThan: '', agents: [...AGENT_FORMATS] };
    draft.prefill = '';
    draft.language = '';
    draft.details = '';
    draft.agent = rowOf(undefined);
    for (const s of STAGES) draft.stages[s] = rowOf(undefined);
    for (const b of BUDGET_NAMES)
      for (const f of Object.keys(draft.budgets[b]) as BudgetField[]) draft.budgets[b][f] = '';
    render();
  }
  const restore = h(
    'button',
    {
      class: 'button quiet',
      title: t('settings.restore.title'),
      onclick: () =>
        confirmFirst(
          t('settings.restore.ask'),
          t('settings.restore.message'),
          t('settings.restore'),
          restoreDefaults,
        ),
    },
    t('settings.restore'),
  );
  /** The text of the open file preview, which `update` keeps current. */
  let previewText: HTMLElement | undefined;
  /** Updated when the initial detail-card output limit changes, since blank retry follows it. */
  let retryOutputInput: HTMLInputElement | undefined;
  const filePreview = h(
    'button',
    {
      class: 'button quiet',
      title: t('settings.preview.title'),
      onclick: () => {
        if (!draft || !view) return;
        const pre = h(
          'pre',
          { class: 'json-preview' },
          highlighted(preview(draft, view, ctx.state)),
        );
        previewText = pre;
        modal(h('div', null, h('p', { class: 'muted small' }, t('settings.preview.help')), pre), {
          title: t('settings.preview'),
          onClose: () => (previewText = undefined),
        });
      },
    },
    t('settings.preview'),
  );
  const nav = h('nav', { class: 'settings-nav', 'aria-label': t('settings.nav') });
  /** Room below the last section, so that a link can bring any section to the top. */
  const spacer = h('div', { 'aria-hidden': 'true' });
  const main = h('div', { class: 'settings-main' }, body, spacer);
  /** The section a link scrolled to, current while it is in view until the user scrolls. */
  let pinned: string | undefined;
  for (const type of ['wheel', 'touchmove', 'keydown', 'pointerdown'])
    main.addEventListener(type, () => (pinned = undefined), { passive: true });
  const scrollTo = (id: string, smooth: boolean) => {
    const target = body.querySelector<HTMLElement>(`#${id}`);
    if (!target) return;
    if (target instanceof HTMLDetailsElement) target.open = true;
    spacer.style.height = '';
    // Settings that fit show every section already; room added there would grow the dialog.
    if (main.scrollHeight > main.clientHeight) {
      const offset =
        target.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
      spacer.style.height = `${Math.max(0, main.clientHeight - (main.scrollHeight - offset))}px`;
    }
    target.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
    pinned = id;
    mark(id);
  };
  /** Links follow the sections the last render produced. */
  const buildNav = () => {
    const sections = [...body.querySelectorAll<HTMLElement>('[data-nav]')];
    replace(
      nav,
      sections.map((s) =>
        h(
          'a',
          {
            class: 'settings-nav-link',
            href: '#' + s.id,
            'data-target': s.id,
            onclick: (event: Event) => {
              event.preventDefault();
              scrollTo(s.id, true);
            },
          },
          s.dataset.nav!,
        ),
      ),
    );
    spy();
  };
  const mark = (id: string | undefined) => {
    for (const link of nav.querySelectorAll<HTMLElement>('[data-target]'))
      link.classList.toggle('on', link.dataset.target === id);
  };
  /**
   * The section at the top of the scrolled area is current; scrolled to its end without the
   * spacer, the last one.
   */
  const spy = () => {
    const sections = [...body.querySelectorAll<HTMLElement>('[data-nav]')];
    const { top, bottom: end } = main.getBoundingClientRect();
    const pin = pinned && body.querySelector(`#${pinned}`)?.getBoundingClientRect();
    if (pin && pin.top < end && pin.bottom > top) return mark(pinned);
    pinned = undefined;
    const bottom =
      !spacer.offsetHeight &&
      main.scrollHeight > main.clientHeight + 4 &&
      main.scrollTop + main.clientHeight >= main.scrollHeight - 4;
    const current = bottom
      ? sections.at(-1)
      : (sections.filter((s) => s.getBoundingClientRect().top - top <= 48).at(-1) ?? sections[0]);
    mark(current?.id);
  };
  let frame = 0;
  main.addEventListener(
    'scroll',
    () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        spy();
      });
    },
    { passive: true },
  );

  const dirty = () => !!draft && JSON.stringify(draft) !== saved;
  const failed = () =>
    failure && draft && failure.draft === JSON.stringify(draft) ? failure.message : undefined;
  const invalid = () => !!draft && !!view && problems(draft, providerNames(), view).size > 0;

  function loaded(next: ConfigView) {
    view = next;
    draft = draftOf(next);
    saved = JSON.stringify(draft);
    found.clear();
  }

  /**
   * A provider was added, edited or removed on its own: the saved state takes it, and the rows
   * of the draft follow a rename or a removal. Other unsaved edits stay.
   */
  function providerSaved(next: ConfigView, from?: string, to?: string) {
    view = next;
    saved = JSON.stringify(draftOf(next));
    if (from !== undefined) {
      found.forget(from);
      if (draft && from !== to) retarget(draft, from, to ?? '');
    }
    render();
  }

  async function load() {
    try {
      loaded(await api.get<ConfigView>('/api/config'));
      render();
      if (section) scrollTo(section, false);
      section = undefined;
    } catch (error) {
      body.replaceChildren(h('p', { class: 'warn' }, (error as Error).message));
    }
  }

  /**
   * Writes the draft once it is valid. The inputs stay as they are, so typing goes on while it
   * saves; edits made meanwhile save after it.
   */
  async function persist() {
    clearTimeout(timer);
    timer = undefined;
    if (!draft || !view || saving || !dirty() || invalid() || failed()) return;
    const sent = JSON.stringify(draft);
    saving = true;
    update();
    try {
      view = await api.put<ConfigView>('/api/config', inputOf(draft, view));
      saved = sent;
      failure = undefined;
    } catch (error) {
      failure = { draft: sent, message: (error as Error).message };
      toast(t('settings.notSavedToast', { message: failure.message }), 'error');
    } finally {
      saving = false;
      update();
    }
  }

  /**
   * The file changed: a save of this dialog only refreshes what the file reports, and another
   * change replaces the settings unless they wait to be saved.
   */
  async function refresh() {
    if (!draft || !view || saving || dirty()) return;
    const next = await api.get<ConfigView>('/api/config').catch(() => undefined);
    if (!next || !draft || saving || dirty()) return;
    const same =
      JSON.stringify(next.providers) === JSON.stringify(view.providers) &&
      JSON.stringify(inputOf(draftOf(next), next)) === JSON.stringify(inputOf(draft, next));
    if (same) {
      view = next;
      update();
    } else {
      loaded(next);
      render();
    }
  }

  /** The agents table of the last render; provider changes rebuild it in place. */
  let agents: ReturnType<typeof agentTable> | undefined;
  /**
   * Each render fills a new holder before the swap. Moving the old one into the new tree would
   * take the table out of the page early, and the layout the browser runs when the clicked
   * control loses focus would scroll the shorter page.
   */
  let agentsHolder = h('div');
  const agentHealthSig = () =>
    ctx.state.health
      .filter((e) => e.kind === 'agent')
      .map((e) => `${e.id}:${e.state}:${e.runtime ?? ''}`)
      .join('|');
  let lastAgentHealthSig = '';
  function renderAgents() {
    if (!draft || !view) return;
    const d = draft;
    lastAgentHealthSig = agentHealthSig();
    const defaultBase: AgentRow = {
      ...BUILT_IN,
      client: preferredLocalAgent(view, ctx.state.health),
    };
    agents = agentTable({
      view,
      rows: d,
      providers: providerNames,
      health: ctx.state.health,
      discoveries: found,
      fallback: (stage) =>
        stage
          ? { base: resolveRow(d.agent, defaultBase), from: () => t('settings.default') }
          : { base: defaultBase, from: () => undefined },
      changed: (rebuild) => {
        if (rebuild) renderAgents();
        update();
      },
    });
    replace(agentsHolder, agents.element);
  }

  const providerGrid = h('div', { class: 'tiles' });
  const renderProviders = () => {
    if (view) replace(providerGrid, providerTiles(view, ctx.state.health, providerSaved));
  };

  /**
   * Refreshes the save bar, preview, labels and file notes without rebuilding inputs, and
   * saves a valid change shortly after the last edit.
   */
  function update() {
    if (!draft || !view) return;
    const errors = problems(draft, providerNames(), view);
    const keys = [...errors.keys()];
    for (const [id, prefixes] of Object.entries(SECTION_ERRORS))
      nav.querySelector(`[data-target="${id}"]`)?.classList.toggle(
        'has-error',
        keys.some((k) => prefixes.some((p) => k.startsWith(p))),
      );
    const changed = dirty();
    const failedWith = failed();
    if (changed && !saving && !errors.size && !failedWith) {
      clearTimeout(timer);
      timer = setTimeout(() => void persist(), SAVE_DELAY);
    }
    restore.disabled = isDefault(draft);
    retry.hidden = !failedWith;
    status.textContent = failedWith
      ? t('settings.status.failed', { message: failedWith })
      : changed && errors.size
        ? t('settings.status.invalid')
        : saving || changed
          ? t('settings.status.saving')
          : view.exists
            ? t('settings.status.saved')
            : t('settings.status.defaults');
    status.className = `save-status${failedWith || (changed && errors.size) ? ' dirty' : ''}`;
    banner.hidden = view.exists;
    const fileIssues = view.issues.filter((i) => !i.field.startsWith('providers.'));
    if (JSON.stringify(fileIssues) !== issuesShown) {
      issuesShown = JSON.stringify(fileIssues);
      replace(issues, issueList(fileIssues));
    }
    for (const element of body.querySelectorAll<HTMLElement>('[data-error]')) {
      const message = errors.get(element.dataset.error!);
      element.textContent = message ?? '';
      element.hidden = !message;
    }
    for (const edit of body.querySelectorAll<HTMLElement>('[data-source]')) {
      const f = edit.dataset.source as AgentFormat;
      const custom = view.scan.sources?.[f];
      edit.classList.toggle('custom', !!custom);
      edit.title = custom
        ? t('settings.source.custom', { agent: AGENT_NAMES[f], folders: custom.join(', ') })
        : t('settings.source.edit', { agent: AGENT_NAMES[f] });
    }
    if (retryOutputInput)
      retryOutputInput.placeholder = effectiveCallOutput(draft, view).toLocaleString(uiLocale());
    if (previewText) replace(previewText, highlighted(preview(draft, view, ctx.state)));
    agents?.refresh();
  }

  const error = (key: string) =>
    h('div', { class: 'field-error', 'data-error': key, hidden: true });

  const field = (name: string, help: string, control: Child) =>
    h(
      'div',
      { class: 'field' },
      h('label', null, name, helpTip(help)),
      h('div', { class: 'control' }, control),
    );

  const text = (value: string, set: (v: string) => void, attrs: Record<string, string> = {}) =>
    h('input', {
      type: 'text',
      value,
      spellcheck: 'false',
      autocomplete: 'off',
      ...attrs,
      oninput: (e: Event) => {
        set((e.target as HTMLInputElement).value);
        update();
      },
    });

  const choices = (
    options: readonly ConfigOption[],
    value: string,
    defaultId: string,
    set: (v: string) => void,
    omittable = true,
  ) =>
    h(
      'div',
      { class: 'choices', role: 'radiogroup' },
      options.map((o) =>
        h(
          'button',
          {
            type: 'button',
            role: 'radio',
            class: `choice${(value || defaultId) === o.id ? ' on' : ''}`,
            'aria-checked': String((value || defaultId) === o.id),
            title:
              o.id === defaultId
                ? t('settings.choice.useDefault', { label: o.label })
                : t('settings.choice.use', { label: o.label }),
            onclick: () => {
              set(omittable && o.id === defaultId ? '' : o.id);
              render();
            },
          },
          h(
            'b',
            null,
            o.label,
            o.id === defaultId && h('span', { class: 'chip' }, t('settings.defaultChip')),
          ),
          o.description && h('span', null, o.description),
        ),
      ),
    );

  /**
   * One toggle per agent, with a button that edits the folders a scan reads for it; the draft
   * lists the agents switched on in their usual order.
   */
  const agentToggles = (d: Draft) =>
    h(
      'div',
      { class: 'agent-toggles', role: 'group', 'aria-label': t('settings.scanAgents') },
      AGENT_FORMATS.map((f) => {
        const on = d.scan.agents.includes(f);
        return h(
          'span',
          { class: `agent-source${on ? ' on' : ''}` },
          h(
            'button',
            {
              type: 'button',
              class: `agent-toggle${on ? ' on' : ''}`,
              'aria-pressed': String(on),
              title: on
                ? t('settings.scanAgent.stop', { agent: AGENT_NAMES[f] })
                : t('settings.scanAgent.start', { agent: AGENT_NAMES[f] }),
              onclick: () => {
                d.scan.agents = AGENT_FORMATS.filter((a) =>
                  a === f ? !on : d.scan.agents.includes(a),
                );
                render();
              },
            },
            logo(FORMAT_LOGOS[f]),
            AGENT_NAMES[f],
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'agent-source-edit',
              'data-source': f,
              'aria-label': t('settings.source.editLabel', { agent: AGENT_NAMES[f] }),
              onclick: () => openSources(ctx, f),
            },
            icon('pencil'),
          ),
        );
      }),
    );

  const issueList = (list: readonly { message: string }[]) =>
    list.length > 0 &&
    h(
      'ul',
      { class: 'issues' },
      list.map((i) => h('li', null, i.message)),
    );

  function budgetTable(): HTMLElement {
    const d = draft!;
    const defaults = view!.options.budgets;
    return h(
      'div',
      { class: 'budget-table' },
      h(
        'div',
        { class: 'budget-row head-row' },
        h('span', null, t('settings.budget.appliesTo')),
        BUDGET_TABLE_FIELDS.map((f) => h('span', null, BUDGET_COLUMNS[f])),
      ),
      BUDGET_NAMES.map((b) => {
        const row = h(
          'div',
          { class: b === 'presentation' ? 'budget-row has-sub' : 'budget-row' },
          h(
            'div',
            { class: 'stage-name' },
            h('b', null, BUDGET_ROWS[b].label, helpTip(BUDGET_ROWS[b].description)),
          ),
          BUDGET_TABLE_FIELDS.map((f) => {
            const fallback = defaults[b]?.[f];
            if (fallback === undefined)
              return h(
                'span',
                {
                  class: 'muted small budget-none',
                  title: t('settings.budget.rounds'),
                },
                '—',
              );
            return h(
              'div',
              null,
              text(d.budgets[b][f] ?? '', (v) => (d.budgets[b][f] = v), {
                inputmode: 'numeric',
                placeholder: fallback.toLocaleString(uiLocale()),
                'aria-label': t('settings.budget.cell', {
                  field: BUDGET_COLUMNS[f],
                  row: BUDGET_ROWS[b].label,
                }),
              }),
              error(`budget.${b}.${f}`),
            );
          }),
        );
        return b === 'presentation' ? [row, presentationCallLimits()] : row;
      }),
    );
  }

  function presentationCallLimits(): HTMLElement {
    const d = draft!;
    const v = view!;
    const { min, max } = v.options.outputTokenRange;
    const locale = uiLocale();
    const range = { least: min.toLocaleString(locale), most: max.toLocaleString(locale) };
    const callFallback = v.options.budgets.presentation?.maxCallOutputTokens ?? 8000;
    const callLabel = t('settings.budget.maxCallOutputTokens');
    const retryLabel = t('settings.budget.retryOutputTokens');
    const retryInput = text(
      d.budgets.presentation.retryOutputTokens ?? '',
      (value) => (d.budgets.presentation.retryOutputTokens = value),
      {
        class: 'count-input',
        inputmode: 'numeric',
        placeholder: effectiveCallOutput(d, v).toLocaleString(locale),
        'aria-label': t('settings.budget.cell', {
          field: retryLabel,
          row: BUDGET_ROWS.presentation.label,
        }),
      },
    ) as HTMLInputElement;
    retryOutputInput = retryInput;
    return h(
      'div',
      { class: 'budget-sub' },
      h(
        'div',
        { class: 'budget-sub-list' },
        h(
          'div',
          { class: 'budget-sub-item' },
          h(
            'label',
            null,
            callLabel,
            helpTip(t('settings.budget.maxCallOutputTokens.help', range)),
          ),
          h(
            'div',
            null,
            text(
              d.budgets.presentation.maxCallOutputTokens ?? '',
              (value) => (d.budgets.presentation.maxCallOutputTokens = value),
              {
                class: 'count-input',
                inputmode: 'numeric',
                placeholder: callFallback.toLocaleString(locale),
                'aria-label': t('settings.budget.cell', {
                  field: callLabel,
                  row: BUDGET_ROWS.presentation.label,
                }),
              },
            ),
            error('budget.presentation.maxCallOutputTokens'),
          ),
        ),
        h(
          'div',
          { class: 'budget-sub-item' },
          h('label', null, retryLabel, helpTip(t('settings.budget.retryOutputTokens.help', range))),
          h('div', null, retryInput, error('budget.presentation.retryOutputTokens')),
        ),
      ),
    );
  }

  function render() {
    if (!draft || !view) return;
    const d = draft;
    const v = view;
    pathNote.textContent = v.path;
    agentsHolder = h('div');
    renderAgents();
    renderProviders();
    replace(
      body,
      banner,
      issues,
      h(
        'section',
        { class: 'card', id: 'settings-general', 'data-nav': t('settings.general') },
        h('h2', null, t('settings.general')),
        CONCURRENCY_NAMES.map((c) => {
          const most = v.options.concurrency.max[c];
          return field(
            CONCURRENCY_FIELDS[c].label,
            `${CONCURRENCY_FIELDS[c].help} ${t('settings.rangeHint', { most })}`,
            [
              text(d.concurrency[c], (x) => (d.concurrency[c] = x), {
                class: 'count-input',
                inputmode: 'numeric',
                placeholder: String(v.options.concurrency.defaults[c]),
                'aria-label': CONCURRENCY_FIELDS[c].label,
              }),
              error('concurrency.' + c),
            ],
          );
        }),
        field(
          t('settings.scanRange'),
          t('settings.scanRange.help', { most: v.options.scan.maxDays }),
          [
            h(
              'div',
              { class: 'inline-field' },
              text(d.scan.days, (x) => (d.scan.days = x), {
                class: 'count-input',
                inputmode: 'numeric',
                placeholder: String(v.options.scan.days),
                'aria-label': t('settings.scanRange.label'),
              }),
              h('span', { class: 'muted' }, t('settings.days')),
            ),
            error('scan.days'),
          ],
        ),
        field(t('settings.short'), t('settings.short.help'), [
          h(
            'div',
            { class: 'inline-field' },
            h('span', { class: 'muted' }, t('settings.short.before')),
            text(d.scan.moreActionsThan, (x) => (d.scan.moreActionsThan = x), {
              class: 'count-input',
              inputmode: 'numeric',
              placeholder: String(v.options.scan.moreActionsThan),
              'aria-label': t('settings.short.label'),
            }),
            h('span', { class: 'muted' }, t('settings.short.after')),
          ),
          error('scan.moreActionsThan'),
        ]),
        field(t('settings.scanAgents'), t('settings.scanAgents.help'), [
          agentToggles(d),
          error('scan.agents'),
        ]),
        field(
          t('settings.disk'),
          t('settings.disk.help'),
          h(
            'button',
            {
              type: 'button',
              class: 'button',
              title: t('settings.cleanUp.title'),
              onclick: () => openCleanUp(v.options.scan.days),
            },
            t('settings.cleanUp'),
          ),
        ),
      ),
      h(
        'section',
        { class: 'card', id: 'settings-agents', 'data-nav': t('settings.agents') },
        h('h2', null, t('settings.agents')),
        field(
          t('settings.prefill'),
          t('settings.prefill.help'),
          choices(PREFILL_OPTIONS, d.prefill, 'last', (x) => (d.prefill = x)),
        ),
        field(
          t('settings.language'),
          t('settings.language.help'),
          choices(
            LANGUAGE_OPTIONS,
            d.language,
            uiLanguage(),
            (x) => (d.language = x),
            uiLanguage() === (ctx.state.uiLanguage ?? 'en'),
          ),
        ),
        field(
          t('settings.details'),
          t('settings.details.help'),
          choices(DETAIL_OPTIONS, d.details, 'none', (x) => (d.details = x)),
        ),
        agentsHolder,
      ),
      h(
        'section',
        { class: 'card', id: 'settings-providers', 'data-nav': t('settings.providers') },
        h('h2', null, t('settings.providers')),
        providerGrid,
      ),
      h(
        'section',
        { class: 'card', id: 'settings-budgets', 'data-nav': t('settings.budgets') },
        h('h2', null, t('settings.budgets')),
        budgetTable(),
      ),
    );
    buildNav();
    update();
  }

  function confirmFirst(title: string, message: string, action: string, run: () => void) {
    const ask = modal(
      h(
        'div',
        { class: 'confirm' },
        h('p', null, message),
        h(
          'div',
          { class: 'modal-actions' },
          h(
            'button',
            {
              class: 'button quiet',
              title: t('settings.keepEditing.title'),
              onclick: () => ask.close(),
            },
            t('settings.keepEditing'),
          ),
          h(
            'button',
            {
              class: 'button danger',
              onclick: () => {
                ask.close();
                run();
              },
            },
            action,
          ),
        ),
      ),
      { title },
    );
  }

  /** A valid change waiting for its save is written now; one that cannot be is confirmed. */
  function canClose(): boolean {
    if (!dirty() || saving) return true;
    const reason = failed()
      ? t('settings.close.failed', { message: failed() })
      : invalid()
        ? t('settings.close.invalid')
        : undefined;
    if (!reason) {
      void persist();
      return true;
    }
    confirmFirst(
      t('settings.close.ask'),
      t('settings.close.message', { reason }),
      t('settings.close.confirm'),
      () => dialog.close(),
    );
    return false;
  }

  const beforeUnload = (event: BeforeUnloadEvent) => {
    if (dirty()) event.preventDefault();
  };
  window.addEventListener('beforeunload', beforeUnload);
  const off = ctx.on((event) => {
    if (event.type === 'config') void refresh();
    if (event.type === 'health') {
      renderProviders();
      if (agentHealthSig() !== lastAgentHealthSig && !agentsHolder.contains(document.activeElement))
        renderAgents();
    }
    if (event.type === 'state') update();
  });
  const dialog = modal(
    [
      h('div', { class: 'settings-layout' }, nav, main),
      h(
        'div',
        { class: 'save-bar' },
        status,
        retry,
        pathNote,
        h('span', { class: 'grow' }),
        filePreview,
        restore,
      ),
    ],
    {
      title: t('settings.title'),
      className: 'settings-modal',
      canClose,
      onClose: () => {
        shown = undefined;
        if (timer) void persist();
        off();
        window.removeEventListener('beforeunload', beforeUnload);
        cancelAnimationFrame(frame);
      },
    },
  );
  shown = (next) => {
    if (next) scrollTo(next, true);
  };
  void load();
}

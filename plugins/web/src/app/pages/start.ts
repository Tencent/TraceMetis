import {
  estimateTokens,
  type AnalysisSummary,
  type ConfigOption,
  type ConfigView,
  type Language,
  type SessionEntry,
} from '../../shared/protocol.js';
import { api } from '../api.js';
import type { AppContext } from '../app.js';
import { agentTestList, agentTestSummary, planAgentTest, runAgentTest } from '../connectivity.js';
import { bytes, compact, h, modal, replace, toast, type Child } from '../dom.js';
import { explainError } from '../errors.js';
import { t, tp, uiLanguage } from '../i18n.js';
import { iconic } from '../icons.js';
import { helpTip } from '../tooltip.js';
import { agentPicker, prefilled } from './agent-picker.js';

const ACTIVE_MS = 10 * 60 * 1000;

/** Written to in the last 10 minutes, so its agent probably still works. */
export const isActive = (s: SessionEntry) =>
  !!s.updatedAt && Date.now() - Date.parse(s.updatedAt) < ACTIVE_MS;

/** Why a session cannot be analyzed, if it cannot. */
export function blocked(s: SessionEntry): string | undefined {
  if (s.error) return explainError(s.error).text;
  if (!s.conversion) return t('sessions.start.notConverted');
  if (s.conversion.sessions > 1) return t('sessions.start.severalSessions');
  if (!s.conversion.actions) return t('sessions.start.noActions');
  return undefined;
}

export const basename = (path: string | undefined) =>
  path?.split(/[\\/]/).filter(Boolean).at(-1) ?? '';

export function tokens(list: readonly SessionEntry[]) {
  return list.reduce(
    (sum, s) => {
      const e = estimateTokens(s.conversion);
      return { input: sum.input + e.input, output: sum.output + e.output };
    },
    { input: 0, output: 0 },
  );
}

const estimateNote = (estimate: { input: number; output: number }) =>
  h(
    'span',
    { class: 'start-estimate' },
    // The placeholders stay in the text, so each number lands in bold where the language puts it.
    ...t('sessions.start.estimate')
      .split(/(\{input\}|\{output\})/u)
      .map((part) =>
        part === '{input}'
          ? h('b', null, compact(estimate.input))
          : part === '{output}'
            ? h('b', null, compact(estimate.output))
            : part,
      ),
    helpTip(t('sessions.start.estimateHelp')),
  );

/** `Title · 92 actions · 121 KB`, or the count of sessions for several. */
function sessionsLine(chosen: readonly SessionEntry[]): Child {
  const actions = chosen.reduce((n, s) => n + (s.conversion?.actions ?? 0), 0);
  const size = chosen.reduce((n, s) => n + (s.sizeBytes ?? s.conversion?.sizeBytes ?? 0), 0);
  const name = chosen.length === 1 ? (chosen[0]!.title ?? basename(chosen[0]!.path)) : '';
  return [
    name
      ? h('span', { class: 'start-name', title: name }, name)
      : h(
          'span',
          null,
          tp('sessions.start.sessionsOne', 'sessions.start.sessionsOther', chosen.length),
        ),
    h('span', null, tp('sessions.start.actionsOne', 'sessions.start.actionsOther', actions)),
    size > 0 && h('span', null, bytes(size)),
  ];
}

/** Follow or stop following a session; `changed` runs once the service has it. */
export function followButton(s: SessionEntry, changed: () => void): HTMLElement {
  return h(
    'button',
    {
      class: `button small iconic follow${s.follow ? ' following' : ''}`,
      'aria-pressed': String(!!s.follow),
      title: s.follow ? t('sessions.start.followingTitle') : t('sessions.start.followTitle'),
      onclick: () =>
        void api
          .post(`/api/sessions/${encodeURIComponent(s.id)}/follow`, { follow: !s.follow })
          .then(changed)
          .catch((error: Error) => toast(error.message, 'error')),
    },
    s.follow
      ? iconic('bell-dot', t('sessions.start.following'))
      : iconic('bell', t('sessions.start.follow')),
  );
}

/**
 * Watch live for a session the agent still writes to. It goes on with `target`, the analysis
 * shown or the latest one, keeping its tree; a session without a usable tree starts a new one.
 * A stopped live analysis already offers Resume watching, so it gets no second button.
 */
export function watchButton(
  ctx: AppContext,
  s: SessionEntry,
  target: AnalysisSummary | undefined,
  options: StartOptions,
): HTMLElement | undefined {
  if (target?.mode === 'live' && target.state !== 'complete') return undefined;
  const keep = !!target && target.batches > 0;
  return h(
    'button',
    {
      class: 'button small live iconic',
      title: keep ? t('sessions.start.watchKeepTitle') : t('sessions.start.watchNewTitle'),
      onclick: () => {
        if (!keep) return startAnalyses(ctx, [s], true, options);
        void api
          .post<AnalysisSummary>(`/api/analyses/${encodeURIComponent(target.id)}/watch`)
          .then((summary) => {
            options.started?.([summary]);
            ctx.navigate(`#/analysis/${encodeURIComponent(summary.id)}`);
          })
          .catch((error: Error) => toast(error.message, 'error'));
      },
    },
    iconic('broadcast', t('sessions.start.watchLive')),
  );
}

export const LANGUAGE_OPTIONS: readonly ConfigOption[] = [
  { id: 'en', label: 'English' },
  { id: 'zh', label: '中文' },
];

const LAST_LANGUAGE_KEY = 'tracemetis.start.language';

function savedLastLanguage(): Language | undefined {
  try {
    const raw = localStorage.getItem(LAST_LANGUAGE_KEY);
    return raw === 'en' || raw === 'zh' ? raw : undefined;
  } catch {
    return undefined;
  }
}

function saveLastLanguage(language: Language | undefined) {
  if (!language) return;
  try {
    localStorage.setItem(LAST_LANGUAGE_KEY, language);
  } catch {
    // Private windows may refuse storage.
  }
}

export function forgetLastLanguage() {
  try {
    localStorage.removeItem(LAST_LANGUAGE_KEY);
  } catch {
    // Private windows may refuse storage.
  }
}

/** The language of the latest analysis that records one, from analyses oldest first. */
export const lastLanguage = (analyses: readonly AnalysisSummary[] | undefined) =>
  analyses?.findLast((a) => a.language)?.language;

export interface StartOptions {
  /** Analyses each session already has; a repeat is confirmed first. */
  readonly runCount: (s: SessionEntry) => number;
  /** The language of the session's last analysis, proposed before the saved default. */
  readonly lastLanguage?: (s: SessionEntry) => Language | undefined;
  /** Complete analyses that may run at once; the number in Settings when omitted. */
  readonly concurrency?: number;
  readonly started?: (started: readonly AnalysisSummary[]) => void;
}

/**
 * Starts complete or live analyses of sessions: warns when a session was analyzed before,
 * then asks for the agents and models, prefilled as Settings ask, and opens the result.
 */
export function startAnalyses(
  ctx: AppContext,
  chosen: readonly SessionEntry[],
  live: boolean,
  options: StartOptions,
) {
  const again = chosen.filter((s) => options.runCount(s) > 0);
  const repeat = chosen.length === 1 && again.length === 1;
  const title = live
    ? t('sessions.start.titleWatch')
    : repeat
      ? t('sessions.start.titleRepeat')
      : chosen.length === 1
        ? t('sessions.start.titleOne')
        : t('sessions.start.titleMany', { n: chosen.length });
  if (!again.length) {
    chooseAgents(ctx, chosen, live, title, repeat, options);
    return;
  }
  const count = options.runCount(chosen[0]!);
  const proceed = h(
    'button',
    {
      class: 'button primary',
      title: t('sessions.start.continueTitle'),
    },
    t('sessions.start.continue'),
  );
  const warning = modal(
    h(
      'div',
      { class: 'confirm' },
      h(
        'p',
        { class: 'warn-note' },
        h(
          'b',
          null,
          repeat
            ? count === 1
              ? t('sessions.start.analyzedOnce')
              : t('sessions.start.analyzedTimes', { n: count })
            : t('sessions.start.someAnalyzed', { n: again.length }),
        ),
        t('sessions.start.repeatNote'),
      ),
      h(
        'div',
        { class: 'modal-actions' },
        h(
          'button',
          {
            class: 'button quiet',
            title: t('sessions.start.cancelTitle'),
            onclick: () => warning.close(),
          },
          t('sessions.start.cancel'),
        ),
        proceed,
      ),
    ),
    { title },
  );
  proceed.addEventListener('click', () => {
    warning.close();
    chooseAgents(ctx, chosen, live, title, repeat, options);
  });
}

function chooseAgents(
  ctx: AppContext,
  chosen: readonly SessionEntry[],
  live: boolean,
  title: string,
  repeat: boolean,
  options: StartOptions,
) {
  const estimate = tokens(chosen);
  const start = h(
    'button',
    { class: 'button primary', disabled: true, title: t('sessions.start.loadingAgents') },
    live
      ? t('sessions.start.startWatching')
      : repeat
        ? t('sessions.start.startNew')
        : chosen.length === 1
          ? t('sessions.start.startOne')
          : t('sessions.start.startMany', { n: chosen.length }),
  );
  let picker: ReturnType<typeof agentPicker> | undefined;
  const agents = h(
    'div',
    { class: 'agents-choice' },
    h('p', { class: 'muted' }, t('sessions.start.loading')),
  );
  const prefill = h('span', { class: 'muted' });
  // The sessions' last language when they agree, else the saved default, else English.
  const previous = chosen.map((s) => options.lastLanguage?.(s));
  const agreed = previous.every((l) => l === previous[0]) ? previous[0] : undefined;
  let language: Language | undefined;
  const languageChoices = h('div', {
    class: 'segmented',
    role: 'radiogroup',
    'aria-label': t('sessions.start.outputLanguage'),
  });
  const showLanguage = () =>
    languageChoices.replaceChildren(
      ...LANGUAGE_OPTIONS.map((o) =>
        h(
          'button',
          {
            type: 'button',
            role: 'radio',
            class: language === o.id ? 'on' : '',
            'aria-checked': String(language === o.id),
            title: t('sessions.start.writeIn', { language: o.label }),
            onclick: () => {
              language = o.id as Language;
              showLanguage();
            },
          },
          o.label,
        ),
      ),
    );
  // Settings say whether to write the detail cards; without a choice there, they are not.
  const detailsBox = h('input', { type: 'checkbox' });
  const testTitle = t('sessions.start.testTitle');
  const test = h(
    'button',
    { type: 'button', class: 'button quiet', disabled: true, title: testTitle },
    t('sessions.start.test'),
  );
  const testResults = h('div');
  const stale = h('p', { class: 'agent-test-stale', hidden: true }, t('sessions.start.testStale'));
  const testSection = h(
    'section',
    { class: 'start-section', hidden: true },
    h(
      'div',
      { class: 'start-head' },
      h('h3', null, t('sessions.start.test')),
      h('span', { class: 'muted' }, t('sessions.start.testSub')),
    ),
    stale,
    testResults,
  );
  let testing = false;
  /** The choices the shown results are for. */
  let tested: string | undefined;
  const checked = () => {
    const problem = picker?.problem();
    start.disabled = !picker || !!problem;
    start.title =
      problem ?? (live ? t('sessions.start.startLive') : t('sessions.start.startLocal'));
    test.disabled = !picker || !!problem || testing;
    test.title = problem ?? testTitle;
    stale.hidden = !picker || tested === undefined || tested === JSON.stringify(picker.value());
  };
  let lastView: ConfigView | undefined;
  const show = (view: ConfigView) => {
    lastView = view;
    if (!picker) {
      picker = agentPicker(prefilled(view, ctx.state.health), checked, ctx.state.health);
      agents.replaceChildren(picker.element);
      detailsBox.checked = view.details === 'all';
      prefill.textContent =
        (view.prefill ?? 'last') === 'last' && view.lastUsed
          ? t('sessions.start.prefillLast')
          : t('sessions.start.prefillSettings');
    }
    if (!language) {
      const remembered =
        (view.prefill ?? 'last') === 'last'
          ? (savedLastLanguage() ?? view.lastLanguage ?? agreed)
          : agreed;
      language = remembered ?? view.language ?? uiLanguage();
      showLanguage();
    }
    picker.show(view, ctx.state.health);
    checked();
  };
  const load = () =>
    api.get<ConfigView>('/api/config').then(show, (error: unknown) => {
      agents.replaceChildren(h('p', { class: 'warn' }, (error as Error).message));
    });
  // Providers and models saved in Settings, here or in another tab, show up here.
  const off = ctx.on((event) => {
    if (event.type === 'config') void load();
    if ((event.type === 'health' || event.type === 'state') && lastView) show(lastView);
  });
  void load();
  const dialog = modal(
    h(
      'div',
      { class: 'start-body' },
      live ? h('p', { class: 'start-note' }, t('sessions.start.liveNote')) : null,
      chosen.length > 1 &&
        h(
          'ul',
          { class: 'confirm-list' },
          chosen
            .slice(0, 12)
            .map((s) =>
              h(
                'li',
                null,
                h('span', { class: 'title' }, s.title ?? basename(s.path)),
                h(
                  'span',
                  { class: 'muted' },
                  ` · ${tp('sessions.start.actionsOne', 'sessions.start.actionsOther', s.conversion?.actions ?? 0)}`,
                ),
              ),
            ),
          chosen.length > 12 &&
            h('li', { class: 'muted' }, t('sessions.start.more', { n: chosen.length - 12 })),
        ),
      h(
        'section',
        { class: 'start-section' },
        h(
          'div',
          { class: 'start-head' },
          h('h3', null, t('sessions.start.engine')),
          prefill,
          h('span', { class: 'grow' }),
          h(
            'button',
            {
              type: 'button',
              class: 'link',
              title: t('sessions.start.providersTitle'),
              onclick: () => ctx.openSettings('settings-providers'),
            },
            t('sessions.start.providers'),
          ),
        ),
        agents,
      ),
      h(
        'section',
        { class: 'start-section' },
        h(
          'div',
          { class: 'start-head' },
          h('h3', null, t('sessions.start.outputLanguage')),
          h('span', { class: 'muted' }, t('sessions.start.languageSub')),
        ),
        languageChoices,
      ),
      testSection,
      h(
        'div',
        { class: 'start-foot' },
        h(
          'div',
          { class: 'start-foot-text' },
          h(
            'label',
            {
              class: 'check',
              title: t('sessions.start.detailsTitle'),
            },
            detailsBox,
            h('b', null, t('sessions.start.details')),
            h('span', { class: 'muted' }, t('sessions.start.detailsCost')),
          ),
          estimateNote(estimate),
        ),
        h(
          'div',
          { class: 'start-buttons' },
          h(
            'button',
            {
              class: 'button quiet',
              title: t('sessions.start.cancelTitle'),
              onclick: () => dialog.close(),
            },
            t('sessions.start.cancel'),
          ),
          test,
          start,
        ),
      ),
    ),
    {
      title,
      subtitle: sessionsLine(chosen),
      wide: true,
      className: 'start-modal',
      onClose: off,
    },
  );
  test.addEventListener('click', () => {
    if (!picker) return;
    const choices = picker.value();
    testing = true;
    tested = undefined;
    checked();
    replace(test, h('span', { class: 'spinner' }), t('sessions.start.testing'));
    testSection.hidden = false;
    replace(testResults, h('p', { class: 'muted' }, t('sessions.start.finding')));
    void (async () => {
      try {
        const plan = await planAgentTest(choices);
        replace(testResults, agentTestList(plan.entries, true));
        testSection.scrollIntoView({ block: 'nearest' });
        const result = await runAgentTest(choices);
        tested = JSON.stringify(choices);
        replace(testResults, agentTestList(result.entries), agentTestSummary(result.entries));
      } catch (error) {
        replace(testResults, h('p', { class: 'warn' }, (error as Error).message));
      } finally {
        testing = false;
        replace(test, t('sessions.start.test'));
        checked();
      }
    })();
  });
  start.addEventListener('click', async () => {
    if (!picker) return;
    start.disabled = true;
    try {
      saveLastLanguage(language);
      const started = await api.post<AnalysisSummary[]>('/api/analyses', {
        sessions: chosen.map((s) => s.id),
        ...(live ? { live: true } : {}),
        ...(language ? { language } : {}),
        details: detailsBox.checked,
        agents: picker.value(),
        ...(options.concurrency ? { concurrency: options.concurrency } : {}),
      });
      dialog.close();
      options.started?.(started);
      ctx.navigate(
        started.length === 1 ? `#/analysis/${encodeURIComponent(started[0]!.id)}` : '#/analyses',
      );
    } catch (error) {
      checked();
      toast((error as Error).message, 'error');
    }
  });
}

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
import { bytes, compact, h, modal, plural, replace, toast, type Child } from '../dom.js';
import { explainError } from '../errors.js';
import { iconic } from '../icons.js';
import { helpTip } from '../tooltip.js';
import { agentPicker, prefilled } from './agent-picker.js';
import { serviceChoice } from './service-settings.js';

const ACTIVE_MS = 10 * 60 * 1000;

/** Written to in the last 10 minutes, so its agent probably still works. */
export const isActive = (s: SessionEntry) =>
  !!s.updatedAt && Date.now() - Date.parse(s.updatedAt) < ACTIVE_MS;

/** Why a session cannot be analyzed, if it cannot. */
export function blocked(s: SessionEntry): string | undefined {
  if (s.error) return explainError(s.error).text;
  if (!s.conversion) return 'Not converted yet';
  if (s.conversion.sessions > 1) return 'The file contains several sessions';
  if (!s.conversion.actions) return 'The session has no actions';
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

const estimateNote = (t: { input: number; output: number }) =>
  h(
    'span',
    { class: 'start-estimate' },
    'Estimated about ',
    h('b', null, compact(t.input)),
    ' input / ',
    h('b', null, compact(t.output)),
    ' output tokens',
    helpTip(
      'A rough formula over the session size, for reference only; actual usage depends on the model and can differ a lot.',
    ),
  );

/** `Title · 92 actions · 121 KB`, or the count of sessions for several. */
function sessionsLine(chosen: readonly SessionEntry[]): Child {
  const actions = chosen.reduce((n, s) => n + (s.conversion?.actions ?? 0), 0);
  const size = chosen.reduce((n, s) => n + (s.sizeBytes ?? s.conversion?.sizeBytes ?? 0), 0);
  const name = chosen.length === 1 ? (chosen[0]!.title ?? basename(chosen[0]!.path)) : '';
  return [
    name
      ? h('span', { class: 'start-name', title: name }, name)
      : h('span', null, plural(chosen.length, 'session')),
    h('span', null, plural(actions, 'action')),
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
      title: s.follow
        ? 'Following: new actions are added to the latest analysis by themselves, at once when 22 have gathered, otherwise once the log has been quiet for a minute. Click to stop following.'
        : 'Follow this session: whenever new actions appear, continue the latest analysis by itself instead of waiting for Continue.',
      onclick: () =>
        void api
          .post(`/api/sessions/${encodeURIComponent(s.id)}/follow`, { follow: !s.follow })
          .then(changed)
          .catch((error: Error) => toast(error.message, 'error')),
    },
    s.follow ? iconic('bell-dot', 'Following') : iconic('bell', 'Follow'),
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
      title: keep
        ? 'The agent wrote to this session in the last 10 minutes: keep this goal tree and add batches to it while the agent works; finished batches are kept. Finish completes it again.'
        : 'The agent wrote to this session in the last 10 minutes: build the tree while it keeps working',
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
    iconic('broadcast', 'Watch live'),
  );
}

export const LANGUAGE_OPTIONS: readonly ConfigOption[] = [
  { id: 'en', label: 'English' },
  { id: 'zh', label: '中文' },
];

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
    ? 'Watch a running session'
    : repeat
      ? 'Re-analyze this session'
      : chosen.length === 1
        ? 'Analyze this session'
        : `Analyze ${chosen.length} sessions`;
  if (!again.length) {
    chooseAgents(ctx, chosen, live, title, repeat, options);
    return;
  }
  const count = options.runCount(chosen[0]!);
  const proceed = h(
    'button',
    {
      class: 'button primary',
      title: 'Go on to choose the agents; the earlier analyses are kept',
    },
    'Continue',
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
            ? `This session was analyzed ${count === 1 ? 'once' : `${count} times`} before. `
            : `${again.length} of these sessions were analyzed before. `,
        ),
        'Starting creates another, separate analysis and repeats every model call; earlier analyses are kept and stay available.',
      ),
      h(
        'div',
        { class: 'modal-actions' },
        h(
          'button',
          {
            class: 'button quiet',
            title: 'Close without starting anything',
            onclick: () => warning.close(),
          },
          'Cancel',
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
  const t = tokens(chosen);
  const start = h(
    'button',
    { class: 'button primary', disabled: true, title: 'Loading the agents…' },
    live
      ? 'Start watching'
      : repeat
        ? 'Start a new analysis'
        : chosen.length === 1
          ? 'Start analysis'
          : `Start ${chosen.length} analyses`,
  );
  let picker: ReturnType<typeof agentPicker> | undefined;
  const agents = h('div', { class: 'agents-choice' }, h('p', { class: 'muted' }, 'Loading…'));
  const prefill = h('span', { class: 'muted' });
  // The sessions' last language when they agree, else the saved default, else English.
  const previous = chosen.map((s) => options.lastLanguage?.(s));
  const agreed = previous.every((l) => l === previous[0]) ? previous[0] : undefined;
  let language: Language | undefined;
  const languageChoices = h('div', {
    class: 'segmented',
    role: 'radiogroup',
    'aria-label': 'Output language',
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
            title: `Write this analysis in ${o.label}`,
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
  const testTitle =
    'Send each agent and model chosen above a short message, to check that it answers before the analysis starts; uses a very small number of tokens';
  const test = h(
    'button',
    { type: 'button', class: 'button quiet', disabled: true, title: testTitle },
    'Connectivity test',
  );
  const testResults = h('div');
  const stale = h(
    'p',
    { class: 'agent-test-stale', hidden: true },
    'The choices above changed since this test; test again to check them.',
  );
  const testSection = h(
    'section',
    { class: 'start-section', hidden: true },
    h(
      'div',
      { class: 'start-head' },
      h('h3', null, 'Connectivity test'),
      h('span', { class: 'muted' }, 'A short message to each agent and model of this analysis'),
    ),
    stale,
    testResults,
  );
  let testing = false;
  /** The choices the shown results are for. */
  let tested: string | undefined;
  let service: ReturnType<typeof serviceChoice> | undefined;
  const serviceHolder = h('div');
  const serviceSection = h(
    'section',
    { class: 'start-section', hidden: true },
    h(
      'div',
      { class: 'start-head' },
      h('h3', null, 'Where to analyze'),
      h('span', { class: 'muted' }, 'This computer’s agents, or the analysis service in Settings'),
      h('span', { class: 'grow' }),
      h(
        'button',
        {
          type: 'button',
          class: 'link',
          title: 'Opens Settings over this dialog at the analysis service',
          onclick: () => ctx.openSettings('settings-service'),
        },
        'Service settings',
      ),
    ),
    serviceHolder,
  );
  const engineSection = h(
    'section',
    { class: 'start-section' },
    h(
      'div',
      { class: 'start-head' },
      h('h3', null, 'Analysis engine'),
      prefill,
      h('span', { class: 'grow' }),
      h(
        'button',
        {
          type: 'button',
          class: 'link',
          title: 'Opens Settings over this dialog; saved providers and models show up here',
          onclick: () => ctx.openSettings('settings-providers'),
        },
        'Manage providers',
      ),
    ),
    agents,
  );
  const checked = () => {
    const remote = !!service?.remote();
    const problem = remote ? service!.problem() : picker?.problem();
    engineSection.hidden = remote;
    test.hidden = remote;
    if (remote) testSection.hidden = true;
    start.disabled = !picker || !!problem;
    start.title =
      problem ??
      (remote
        ? 'Send the session to the analysis service and analyze it there; the tree shows here as it grows'
        : live
          ? 'Start building the tree now and keep adding to it while the agent works'
          : 'Start the analysis with these agents; it runs in the background');
    test.disabled = !picker || !!problem || testing;
    test.title = problem ?? testTitle;
    stale.hidden = !picker || tested === undefined || tested === JSON.stringify(picker.value());
  };
  const show = (view: ConfigView) => {
    if (!service && view.service?.url) {
      service = serviceChoice(view, live, checked);
      serviceHolder.replaceChildren(service.element);
      serviceSection.hidden = false;
    }
    if (!picker) {
      picker = agentPicker(prefilled(view), checked);
      agents.replaceChildren(picker.element);
      detailsBox.checked = view.details === 'all';
      prefill.textContent =
        (view.prefill ?? 'last') === 'last' && view.lastUsed
          ? 'Prefilled from your last analysis'
          : 'Prefilled from Settings';
    }
    if (!language) {
      language = agreed ?? view.language ?? 'en';
      showLanguage();
    }
    picker.show(view);
    checked();
  };
  const load = () =>
    api.get<ConfigView>('/api/config').then(show, (error: unknown) => {
      agents.replaceChildren(h('p', { class: 'warn' }, (error as Error).message));
    });
  // Providers and models saved in Settings, here or in another tab, show up here.
  const off = ctx.on((event) => {
    if (event.type === 'config') void load();
  });
  void load();
  const dialog = modal(
    h(
      'div',
      { class: 'start-body' },
      live
        ? h(
            'p',
            { class: 'start-note' },
            'TraceMetis re-reads this session every few seconds and adds a batch to the tree whenever enough new actions arrive; the session is only read, never changed. Stop watching at any time, or choose Finish when the agent is done to complete the tree.',
          )
        : null,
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
                h('span', { class: 'muted' }, ` · ${plural(s.conversion?.actions ?? 0, 'action')}`),
              ),
            ),
          chosen.length > 12 && h('li', { class: 'muted' }, `and ${chosen.length - 12} more`),
        ),
      serviceSection,
      engineSection,
      h(
        'section',
        { class: 'start-section' },
        h(
          'div',
          { class: 'start-head' },
          h('h3', null, 'Output language'),
          h('span', { class: 'muted' }, 'Used for goal names, conclusions and detail cards'),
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
              title:
                'A card holds the reader questions and facts of one block. Without them the tree shows names and conclusions; the analysis page can still write the cards of every block or of one block at a time.',
            },
            detailsBox,
            h('b', null, 'Write a detail card for every block when done'),
            h('span', { class: 'muted' }, '3 more model calls per block'),
          ),
          estimateNote(t),
        ),
        h(
          'div',
          { class: 'start-buttons' },
          h(
            'button',
            {
              class: 'button quiet',
              title: 'Close without starting anything',
              onclick: () => dialog.close(),
            },
            'Cancel',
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
    replace(test, h('span', { class: 'spinner' }), 'Testing…');
    testSection.hidden = false;
    replace(testResults, h('p', { class: 'muted' }, 'Finding the agents and models…'));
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
        replace(test, 'Connectivity test');
        checked();
      }
    })();
  });
  start.addEventListener('click', async () => {
    if (!picker) return;
    start.disabled = true;
    const remote = !!service?.remote();
    const profile = service?.profile();
    try {
      const started = await api.post<AnalysisSummary[]>('/api/analyses', {
        sessions: chosen.map((s) => s.id),
        ...(live ? { live: true } : {}),
        ...(language ? { language } : {}),
        details: detailsBox.checked,
        ...(remote ? { service: profile ? { profile } : {} } : { agents: picker.value() }),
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

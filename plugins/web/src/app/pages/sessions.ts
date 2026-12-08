import {
  AGENT_FORMATS,
  AGENT_NAMES,
  scanBusy,
  type AgentFormat,
  type AnalysisSummary,
  type ConfigView,
  type ConsentState,
  type ScanProgress,
  type SessionEntry,
} from '../../shared/protocol.js';
import { api } from '../api.js';
import type { Page } from '../app.js';
import { bytes, compact, h, relative, replace, stamp, toast } from '../dom.js';
import { icon, iconic } from '../icons.js';
import { FORMAT_LOGOS, logo } from '../logos.js';
import { offerTour, stopTour, type TourStep } from '../tour.js';
import { addSession } from './add-session.js';
import { hostChip, saveScanTarget, savedScanTarget, scanHost, targetSelect } from './ssh.js';
import {
  STATE_LABEL,
  active,
  continueButton,
  errorBlock,
  projectKey,
  runsBySession,
  sessionRunsHref,
} from './common.js';
import { showSessionActions, type ViewOption } from './session-actions.js';
import {
  basename,
  blocked,
  followButton,
  isActive,
  lastLanguage,
  startAnalyses,
  tokens,
  watchButton,
  type StartOptions,
} from './start.js';
import { num, t, tp } from '../i18n.js';

const PAGE = 200;

const COLLAPSED_KEY = 'tracemetis.sessions.collapsed';
const groupKey = projectKey;
/** The location filter: every session, this computer's, or one host's as `ssh:<host>`. */
type Location = 'all' | 'local' | `ssh:${string}`;

const localScan = () => t('sessions.list.localScan');
const remoteScan = (host: string) => t('sessions.list.remoteScan', { host });

export const sessionsPage: Page = (container, ctx, param) => {
  let sessions: readonly SessionEntry[] = [];
  let runs = new Map<string, AnalysisSummary[]>();
  /** The analysis running or queued for a session; a second one is not started. */
  const busy = (s: SessionEntry) => runs.get(s.id)?.find(active);
  const startable = (s: SessionEntry) => !blocked(s) && !busy(s);
  const startOptions: StartOptions = {
    runCount: (s) => Math.max(runs.get(s.id)?.length ?? 0, s.analyses.length),
    lastLanguage: (s) => lastLanguage(runs.get(s.id)),
  };
  let loaded = false;
  let limit = PAGE;
  const selected = new Set<string>();
  /** Analyses run at once: Settings' number, and the most a start may ask for. */
  let concurrency = { saved: 2, max: 8 };
  /** The bar's choice for the current selection; the saved number until one is made. */
  let parallel: number | undefined;
  const initialAgent: 'all' | AgentFormat =
    param && (AGENT_FORMATS as readonly string[]).includes(param) ? (param as AgentFormat) : 'all';
  const filter = {
    q: '',
    agent: initialAgent,
    where: 'all' as Location,
    subagents: false,
    active: false,
  };

  const scanStatus = h('div', { class: 'scan-status' });
  /** The SSH host Rescan reads; this computer when unset. */
  let scanTarget: string | undefined;
  const scanButton = h(
    'button',
    { class: 'button', title: localScan(), onclick: () => void scan(scanTarget) },
    t('sessions.list.rescan'),
  );
  const scanWhere = targetSelect({
    label: t('sessions.list.rescanWhere'),
    value: savedScanTarget(),
    onchange: (target) => {
      scanTarget = target;
      saveScanTarget(target);
      scanButton.title = target ? remoteScan(target) : localScan();
    },
  });
  const consentBox = h('div');
  const listBox = h('div', { class: 'session-list' });
  // A click anywhere in a checkbox's cell toggles it.
  listBox.addEventListener('click', (event) => {
    const target = event.target as Element;
    if (target instanceof HTMLInputElement) return;
    const box = target.closest('.c-check')?.querySelector('input');
    if (box && !box.disabled) box.click();
  });
  const bar = h('div', { class: 'selection-bar', hidden: true });
  const addButton = h(
    'button',
    {
      class: 'button',
      title: t('sessions.list.addTitle'),
      onclick: () =>
        addSession((entry) => {
          selected.add(entry.id);
          void load();
        }),
    },
    icon('plus'),
    t('sessions.add.submit'),
  );

  const search = h('input', {
    type: 'search',
    placeholder: t('sessions.list.searchPlaceholder'),
    'aria-label': t('sessions.list.search'),
    oninput: () => {
      filter.q = search.value.trim().toLowerCase();
      limit = PAGE;
      renderList();
    },
  });
  const agent = h(
    'select',
    {
      'aria-label': t('sessions.list.agent'),
      onchange: () => {
        filter.agent = agent.value as typeof filter.agent;
        history.replaceState(
          null,
          '',
          filter.agent === 'all' ? '#/sessions' : `#/sessions/${encodeURIComponent(filter.agent)}`,
        );
        renderList();
      },
    },
    h('option', { value: 'all' }, t('sessions.list.allAgents')),
    AGENT_FORMATS.map((f) => h('option', { value: f }, AGENT_NAMES[f])),
  );
  agent.value = filter.agent;
  /** Shown once sessions come from SSH hosts; lists the hosts they come from. */
  const hostFilter = h('select', {
    'aria-label': t('sessions.list.location'),
    title: t('sessions.list.locationTitle'),
    hidden: true,
    onchange: () => {
      filter.where = hostFilter.value as Location;
      limit = PAGE;
      renderList();
    },
  });
  const renderLocations = () => {
    const hosts = [...new Set(sessions.flatMap((s) => (s.remote ? [s.remote.target] : [])))].sort();
    hostFilter.hidden = !hosts.length;
    if (filter.where.startsWith('ssh:') && !hosts.includes(filter.where.slice(4)))
      filter.where = 'all';
    replace(
      hostFilter,
      h('option', { value: 'all' }, t('sessions.list.allLocations')),
      h('option', { value: 'local' }, t('sessions.list.local')),
      hosts.map((host) => h('option', { value: `ssh:${host}` }, host)),
    );
    hostFilter.value = filter.where;
  };
  const toggle = (label: string, key: 'subagents' | 'active', title: string) => {
    const input = h('input', {
      type: 'checkbox',
      onchange: () => {
        filter[key] = input.checked;
        renderList();
      },
    });
    return h('label', { class: 'check', title }, input, label);
  };
  const shown = h('span', { class: 'muted small' });
  /** Working directories whose sessions are folded away, kept across visits. */
  const collapsed = new Set<string>(
    (() => {
      try {
        return JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]') as string[];
      } catch {
        return [];
      }
    })(),
  );
  const saveCollapsed = () => {
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
    } catch {
      // Private windows may refuse storage; folding still works for this visit.
    }
  };
  const foldAll = (fold: boolean) => {
    for (const s of visible()) {
      if (fold) collapsed.add(groupKey(s));
      else collapsed.delete(groupKey(s));
    }
    saveCollapsed();
    renderList();
  };
  const filters = h(
    'div',
    { class: 'filters' },
    search,
    agent,
    hostFilter,
    toggle(t('sessions.list.activeNow'), 'active', t('sessions.list.activeTitle')),
    toggle(t('sessions.list.subagents'), 'subagents', t('sessions.list.subagentsTitle')),
    h('span', { class: 'grow' }),
    shown,
    h(
      'button',
      {
        class: 'button small quiet iconic',
        onclick: () => foldAll(true),
        title: t('sessions.list.collapseTitle'),
      },
      iconic('collapse-all', t('sessions.list.collapse')),
    ),
    h(
      'button',
      {
        class: 'button small quiet iconic',
        onclick: () => foldAll(false),
        title: t('sessions.list.expandTitle'),
      },
      iconic('expand-all', t('sessions.list.expand')),
    ),
  );

  container.append(
    h(
      'div',
      { class: 'page-head' },
      h('h1', null, icon('comment-discussion'), t('sessions.list.heading')),
      h('span', { class: 'grow' }),
      scanStatus,
      addButton,
      h('span', { class: 'scan-control' }, scanWhere.element, scanButton),
    ),
    consentBox,
    h('div', { class: 'library' }, filters, listBox),
    bar,
  );

  const setConsent = async (granted: boolean) => {
    const consent = await api.post<ConsentState>('/api/consent', { granted });
    ctx.state = { ...ctx.state, consent };
    renderConsent();
  };

  const scanned = (progress: ScanProgress) => {
    ctx.state = { ...ctx.state, scan: progress };
    renderScan();
  };

  async function scan(target: string | undefined) {
    try {
      if (!ctx.state.consent.granted) await setConsent(true);
      scanned(await api.post<ScanProgress>('/api/sessions/scan', target ? { target } : {}));
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  }

  function renderConsent() {
    const consent = ctx.state.consent;
    scanButton.parentElement!.hidden = !consent.granted;
    if (!consent.granted) {
      consentBox.replaceChildren(
        h(
          'div',
          { class: 'banner' },
          t('sessions.list.consent1'),
          h(
            'button',
            {
              class: 'link',
              title: t('sessions.list.consentScanTitle'),
              onclick: () => void scan(undefined),
            },
            t('sessions.list.consentScan'),
          ),
          t('sessions.list.consent2'),
          h(
            'button',
            {
              class: 'link',
              title: t('sessions.list.consentHostTitle'),
              onclick: () => scanHost(ctx, scanned),
            },
            t('sessions.list.consentHost'),
          ),
          '.',
        ),
      );
    } else consentBox.replaceChildren();
    renderList();
  }

  function renderScan() {
    const s = ctx.state.scan;
    const busy = scanBusy(s);
    scanButton.disabled = scanWhere.disabled = busy;
    scanStatus.classList.toggle('busy', busy);
    if (s.state === 'copying')
      replace(
        scanStatus,
        h('span', { class: 'spinner' }),
        s.copy
          ? t('sessions.home.copying', {
              host: s.target,
              done: num(s.copy.files),
              total: num(s.copy.total),
            })
          : t('sessions.home.listing', { host: s.target }),
        s.copy &&
          h(
            'div',
            {
              class: 'progress',
              title: t('sessions.list.bytesOf', {
                done: bytes(s.copy.bytes),
                total: bytes(s.copy.totalBytes),
              }),
            },
            h('span', {
              style: `width:${s.copy.totalBytes ? Math.round((s.copy.bytes / s.copy.totalBytes) * 100) : 0}%`,
            }),
          ),
      );
    else if (s.state === 'discovering')
      scanStatus.replaceChildren(
        h('span', { class: 'spinner' }),
        s.target
          ? t('sessions.home.lookingOn', { host: s.target, n: num(s.found) })
          : t('sessions.home.looking', { n: num(s.found) }),
      );
    else if (s.state === 'converting')
      scanStatus.replaceChildren(
        h('span', { class: 'spinner' }),
        t('sessions.home.converting', { done: num(s.converted + s.failed), total: num(s.pending) }),
        h(
          'div',
          { class: 'progress' },
          h('span', {
            style: `width:${s.pending ? Math.round(((s.converted + s.failed) / s.pending) * 100) : 0}%`,
          }),
        ),
      );
    else if (s.state === 'done')
      scanStatus.replaceChildren(
        h(
          'span',
          { title: stamp(s.finishedAt) },
          t(s.target ? 'sessions.list.scannedOn' : 'sessions.list.scanned', {
            host: s.target,
            when: relative(s.finishedAt),
          }) +
            ' · ' +
            tp('sessions.start.sessionsOne', 'sessions.start.sessionsOther', s.found) +
            (s.failed ? t('sessions.list.unreadable', { n: num(s.failed) }) : ''),
        ),
      );
    else if (s.state === 'failed')
      scanStatus.replaceChildren(
        h(
          'span',
          { class: 'warn', title: s.error ?? '' },
          t(s.target ? 'sessions.home.scanFailedOn' : 'sessions.home.scanFailed', {
            host: s.target,
            error: s.error ?? t('sessions.home.unknownError'),
          }),
        ),
      );
    else scanStatus.replaceChildren();
  }

  function visible(): SessionEntry[] {
    return sessions.filter((s) => {
      if (filter.agent !== 'all' && s.format !== filter.agent) return false;
      if (
        filter.where === 'local'
          ? !!s.remote
          : filter.where !== 'all' && filter.where !== `ssh:${s.remote?.target}`
      )
        return false;
      if (!filter.subagents && s.parentSession) return false;
      if (filter.active && !isActive(s)) return false;
      if (filter.q) {
        const text =
          `${s.title ?? ''} ${s.request ?? ''} ${s.directory ?? ''} ${s.path} ${s.remote ? `${s.remote.target}:${s.remote.path}` : ''}`.toLowerCase();
        if (!text.includes(filter.q)) return false;
      }
      return true;
    });
  }

  function renderList() {
    const consent = ctx.state.consent;
    const list = visible();
    shown.textContent = loaded ? `${list.length} shown` : '';
    const library = listBox.parentElement!;
    library.hidden = !sessions.length && !consent.granted;
    if (!loaded) {
      listBox.replaceChildren(h('p', { class: 'muted' }, t('sessions.start.loading')));
      return;
    }
    if (!list.length) {
      listBox.replaceChildren(
        h(
          'div',
          { class: 'empty' },
          sessions.length
            ? t('sessions.list.noMatch')
            : scanBusy(ctx.state.scan)
              ? t('sessions.list.looking')
              : t('sessions.list.empty'),
        ),
      );
      renderBar();
      return;
    }
    const page = list.slice(0, limit);
    const selectable = page.filter(startable);
    const all = h('input', {
      type: 'checkbox',
      'aria-label': t('sessions.list.selectAll'),
      title: t('sessions.list.selectAll'),
      onchange: () => {
        for (const s of selectable) {
          if (all.checked) selected.add(s.id);
          else selected.delete(s.id);
        }
        renderList();
      },
    });
    all.checked = selectable.length > 0 && selectable.every((s) => selected.has(s.id));
    all.indeterminate = !all.checked && selectable.some((s) => selected.has(s.id));
    replace(
      listBox,
      h(
        'table',
        { class: 'sessions' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', { class: 'c-check' }, all),
            h('th', null, t('sessions.list.col.session')),
            h('th', null, t('sessions.list.agent')),
            h('th', null, t('sessions.list.col.updated')),
            h('th', { class: 'num' }, t('sessions.list.col.actions')),
            h('th', { class: 'num' }, t('sessions.list.col.size')),
            h('th', null, ''),
          ),
        ),
        groups(page).map(([key, items]) => {
          // A search shows its matches even in folded directories.
          const folded = collapsed.has(key) && !filter.q;
          return h(
            'tbody',
            { class: `dir-group${folded ? ' folded' : ''}` },
            groupRow(key, items, folded),
            !folded && items.map(row),
          );
        }),
      ),
      list.length > limit &&
        h(
          'button',
          {
            class: 'button quiet more',
            title: t('sessions.list.moreTitle'),
            onclick: () => {
              limit += PAGE;
              renderList();
            },
          },
          t('sessions.actions.more', {
            n: num(Math.min(PAGE, list.length - limit)),
            rest: num(list.length - limit),
          }),
        ),
    );
    renderBar();
    // The list renders again for every converted session, so the guide waits for the scan.
    if (!scanBusy(ctx.state.scan)) offerTour(ctx, 'sessions', tourSteps);
  }

  const first = (selector: string) => listBox.querySelector(`tbody:not(.folded) ${selector}`);
  const tourSteps = (): TourStep[] => [
    {
      target: () => listBox.querySelector('[data-tour="analyze"]'),
      title: t('sessions.tour.analyze'),
      text: t('sessions.tour.analyzeText'),
    },
    {
      target: () => first('tr:not(.group-row) .c-check input:not(:disabled)')?.closest('td'),
      title: t('sessions.tour.several'),
      text: t('sessions.tour.severalText'),
    },
    {
      target: () => first('tr.openable .title'),
      title: t('sessions.tour.contents'),
      text: t('sessions.tour.contentsText'),
    },
    {
      target: () => filters,
      title: t('sessions.tour.find'),
      text: t('sessions.tour.findText'),
    },
    {
      target: () => scanButton.parentElement,
      title: t('sessions.tour.rescan'),
      text: t('sessions.tour.rescanText'),
    },
    {
      target: () => addButton,
      title: t('sessions.tour.add'),
      text: t('sessions.tour.addText'),
    },
    {
      target: () => document.querySelector('nav.tabs [data-page="analyses"]'),
      title: t('sessions.tour.follow'),
      text: t('sessions.tour.followText'),
    },
  ];

  /** Groups in list order, so the directory with the latest session comes first. */
  function groups(list: readonly SessionEntry[]): [string, SessionEntry[]][] {
    const map = new Map<string, SessionEntry[]>();
    for (const s of list)
      (map.get(groupKey(s)) ?? map.set(groupKey(s), []).get(groupKey(s))!).push(s);
    return [...map];
  }

  function groupRow(key: string, items: readonly SessionEntry[], folded: boolean): HTMLElement {
    const directory = items[0]?.directory;
    const host = items[0]?.remote?.target;
    const selectable = items.filter(startable);
    const check = h('input', {
      type: 'checkbox',
      'aria-label': t('sessions.list.selectDir'),
      title: t('sessions.list.selectDir'),
      disabled: !selectable.length,
      onchange: () => {
        for (const s of selectable) {
          if (check.checked) selected.add(s.id);
          else selected.delete(s.id);
        }
        renderList();
      },
    });
    check.checked = selectable.length > 0 && selectable.every((s) => selected.has(s.id));
    check.indeterminate = !check.checked && selectable.some((s) => selected.has(s.id));
    const live = items.filter(isActive).length;
    const toggle = () => {
      if (collapsed.has(key)) collapsed.delete(key);
      else collapsed.add(key);
      saveCollapsed();
      renderList();
    };
    return h(
      'tr',
      { class: 'group-row' },
      h('td', { class: 'c-check' }, check),
      h(
        'td',
        { colspan: '6' },
        h(
          'button',
          {
            type: 'button',
            class: 'group-toggle',
            'aria-expanded': String(!folded),
            title: folded ? t('sessions.list.unfold') : t('sessions.list.fold'),
            onclick: toggle,
          },
          icon(folded ? 'chevron-right' : 'chevron-down'),
          icon(folded ? 'folder' : 'folder-opened'),
          h('b', null, directory ? basename(directory) : t('sessions.list.noDir')),
          host && hostChip(host, t('sessions.list.hostChip', { host })),
          directory &&
            h(
              'span',
              { class: 'dir-path', title: host ? `${host}:${directory}` : directory },
              directory,
            ),
          h(
            'span',
            { class: 'muted small' },
            tp('sessions.start.sessionsOne', 'sessions.start.sessionsOther', items.length),
          ),
          live > 0 &&
            h(
              'span',
              { class: 'muted small', title: t('sessions.list.writtenRecently') },
              h('span', { class: 'live-dot' }),
              t('sessions.list.activeCount', { n: num(live) }),
            ),
        ),
      ),
    );
  }

  function row(s: SessionEntry): HTMLElement {
    const reason = blocked(s);
    const live = isActive(s);
    const own = runs.get(s.id) ?? [];
    const running = busy(s);
    const latest = own.at(-1);
    const latestId = latest?.id ?? s.analyses[0];
    const count = Math.max(own.length, s.analyses.length);
    const next =
      latest &&
      !running &&
      continueButton(latest, () =>
        api
          .post(`/api/analyses/${encodeURIComponent(latest.id)}/resume`)
          .catch((error: Error) => toast(error.message, 'error')),
      );
    const check = h('input', {
      type: 'checkbox',
      'aria-label': t('sessions.list.select'),
      disabled: !!reason || !!running,
      title: reason ?? (running ? t('sessions.list.analyzing') : t('sessions.list.selectTitle')),
      onchange: () => {
        if (check.checked) selected.add(s.id);
        else selected.delete(s.id);
        renderList();
      },
    });
    check.checked = selected.has(s.id);
    const analyze =
      !reason && !running
        ? {
            again: count > 0,
            start: (done: () => void) =>
              startAnalyses(ctx, [s], false, {
                ...startOptions,
                started: () => {
                  selected.delete(s.id);
                  done();
                },
              }),
          }
        : undefined;
    const view: ViewOption | undefined = running
      ? {
          href: `#/analysis/${encodeURIComponent(running.id)}`,
          title: t('sessions.list.openRunning'),
          running: STATE_LABEL[running.state],
        }
      : latestId
        ? {
            href: `#/analysis/${encodeURIComponent(latestId)}`,
            title: latest
              ? t('sessions.list.latestTitle', {
                  state: STATE_LABEL[latest.state],
                  when: stamp(latest.createdAt),
                })
              : t('sessions.list.latest'),
          }
        : undefined;
    const openActions = s.conversion && (() => showSessionActions(s, { analyze, view }));
    return h(
      'tr',
      {
        class: `${live ? 'active' : ''}${reason ? ' blocked' : ''}${selected.has(s.id) ? ' selected' : ''}${openActions ? ' openable' : ''}`,
        onclick:
          openActions &&
          ((event: Event) => {
            const target = event.target as Element;
            // The checkbox, the buttons and a text selection keep their own meaning.
            if (target.closest('a, button, input, select, label, summary, .c-check, .c-actions'))
              return;
            if (getSelection()?.isCollapsed === false) return;
            openActions();
          }),
      },
      h('td', { class: 'c-check' }, check),
      h(
        'td',
        { class: 'c-main' },
        h(
          'div',
          {
            class: 'title',
            title: s.request
              ? t('sessions.list.firstRequest', { title: s.title, request: s.request })
              : (s.title ?? ''),
            ...(openActions
              ? {
                  role: 'button',
                  tabindex: '0',
                  'aria-label': s.title
                    ? t('sessions.list.readActions', { title: s.title })
                    : t('sessions.list.readThis'),
                  onkeydown: (event: Event) => {
                    const key = (event as KeyboardEvent).key;
                    if (key !== 'Enter' && key !== ' ') return;
                    event.preventDefault();
                    openActions();
                  },
                }
              : {}),
          },
          icon(s.parentSession ? 'robot' : 'comment-discussion'),
          s.title ?? h('span', { class: 'muted' }, t('sessions.actions.untitled')),
        ),
        h(
          'div',
          { class: 'sub' },
          s.remote
            ? h(
                'span',
                {
                  class: 'path',
                  title: t('sessions.list.copiedTo', {
                    source: `${s.remote.target}:${s.remote.path}`,
                    path: s.path,
                  }),
                },
                basename(s.remote.path),
              )
            : h('span', { class: 'path', title: s.path }, basename(s.path)),
          s.parentSession && h('span', { class: 'chip' }, t('sessions.actions.subagent')),
          s.origin === 'import' && h('span', { class: 'chip' }, t('sessions.list.added')),
        ),
        reason && s.error && errorBlock(s.error),
      ),
      h(
        'td',
        { class: 'c-agent' },
        h(
          'span',
          {
            class: 'agent-mark',
            role: 'img',
            title: AGENT_NAMES[s.format],
            'aria-label': AGENT_NAMES[s.format],
          },
          logo(FORMAT_LOGOS[s.format]),
        ),
      ),
      h(
        'td',
        { class: 'c-time', title: stamp(s.updatedAt) },
        live && h('span', { class: 'live-dot', title: t('sessions.list.writtenRecently') }),
        relative(s.updatedAt),
      ),
      h(
        'td',
        {
          class: 'num',
          title: s.conversion
            ? tp(
                'sessions.actions.userMessagesOne',
                'sessions.actions.userMessagesOther',
                s.conversion.userMessages,
              ) +
              t('sessions.sources.listSep') +
              tp('sessions.actions.eventsOne', 'sessions.actions.eventsOther', s.conversion.events)
            : '',
        },
        s.conversion ? num(s.conversion.actions) : '–',
      ),
      h('td', { class: 'num muted' }, bytes(s.sizeBytes)),
      h(
        'td',
        { class: 'c-actions' },
        view &&
          (view.running
            ? h(
                'a',
                { class: 'button small running', href: view.href, title: view.title },
                h('span', { class: 'pulse' }),
                view.running,
              )
            : h(
                'a',
                { class: 'button small soft iconic', href: view.href, title: view.title },
                iconic('search', t('sessions.actions.view')),
              )),
        next,
        latestId && followButton(s, () => void load()),
        count > 1 &&
          h(
            'a',
            {
              class: 'button small iconic',
              href: sessionRunsHref(s.id),
              title: t('sessions.list.allRunsTitle'),
            },
            icon('history'),
            h('span', { class: 'n', 'aria-hidden': 'true' }, count),
            h('span', { class: 'label' }, t('sessions.list.runs', { n: num(count) })),
          ),
        !reason &&
          !running &&
          h(
            'button',
            {
              class: count ? 'button small iconic' : 'button small soft iconic',
              'data-tour': 'analyze',
              onclick: () => confirmStart([s], false),
              title: count ? t('sessions.actions.againTitle') : t('sessions.actions.analyzeTitle'),
            },
            count
              ? iconic('debug-restart', t('sessions.actions.reanalyze'))
              : iconic('play', t('sessions.actions.analyze')),
          ),
        !reason && !running && live && watchButton(ctx, s, latest, startOptions),
      ),
    );
  }

  function renderBar() {
    const chosen = sessions.filter((s) => selected.has(s.id) && startable(s));
    bar.hidden = !chosen.length;
    if (!chosen.length) {
      parallel = undefined;
      return;
    }
    const estimate = tokens(chosen);
    const atOnce = parallel ?? concurrency.saved;
    const several =
      chosen.length > 1 &&
      h(
        'label',
        {
          class: 'bar-field',
          title: t('sessions.list.concurrencyTitle', { n: concurrency.saved }),
        },
        t('sessions.list.runPrefix'),
        h(
          'select',
          {
            'aria-label': t('sessions.list.atOnceLabel'),
            onchange: (event: Event) => {
              parallel = Number((event.target as HTMLSelectElement).value);
            },
          },
          Array.from({ length: Math.max(concurrency.max, atOnce) }, (_, i) =>
            h('option', { value: String(i + 1), selected: i + 1 === atOnce }, String(i + 1)),
          ),
        ),
        t('sessions.list.atATime'),
      );
    replace(
      bar,
      h(
        'span',
        null,
        t('sessions.list.selectedPrefix'),
        h(
          'b',
          null,
          tp('sessions.start.sessionsOne', 'sessions.start.sessionsOther', chosen.length),
        ),
        t('sessions.list.selectedSuffix'),
      ),
      h(
        'span',
        { class: 'muted', title: t('sessions.list.estimateTitle') },
        '≈ ' +
          t('sessions.list.tokens', {
            input: compact(estimate.input),
            output: compact(estimate.output),
          }),
      ),
      h('span', { class: 'grow' }),
      several,
      h(
        'button',
        {
          class: 'button quiet',
          title: t('sessions.list.clearTitle'),
          onclick: () => {
            selected.clear();
            renderList();
          },
        },
        t('sessions.list.clear'),
      ),
      h(
        'button',
        {
          class: 'button primary',
          title: t('sessions.list.analyzeSelected'),
          onclick: () => confirmStart(chosen, false),
        },
        chosen.length === 1
          ? t('sessions.actions.analyze')
          : t('sessions.start.titleMany', { n: chosen.length }),
      ),
    );
  }

  function confirmStart(chosen: readonly SessionEntry[], live: boolean) {
    startAnalyses(ctx, chosen, live, {
      ...startOptions,
      ...(chosen.length > 1 && parallel ? { concurrency: parallel } : {}),
      started: () => {
        for (const s of chosen) selected.delete(s.id);
      },
    });
  }

  async function load() {
    try {
      const [list, analyses] = await Promise.all([
        api.get<SessionEntry[]>('/api/sessions'),
        api.get<AnalysisSummary[]>('/api/analyses'),
      ]);
      sessions = list;
      runs = runsBySession(analyses);
      loaded = true;
      renderLocations();
      for (const id of [...selected]) if (!sessions.some((s) => s.id === id)) selected.delete(id);
      renderList();
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  }

  /** A file the server cannot read keeps the defaults; Settings shows its problem. */
  async function loadConcurrency() {
    try {
      const view = await api.get<ConfigView>('/api/config');
      const { defaults, max } = view.options.concurrency;
      concurrency = { saved: view.concurrency.analyses ?? defaults.analyses, max: max.analyses };
      renderBar();
    } catch {
      // Starting still uses the server's number.
    }
  }

  let reload: ReturnType<typeof setTimeout> | undefined;
  const off = ctx.on((event) => {
    if (event.type === 'config') void loadConcurrency();
    else if (event.type === 'sessions') {
      clearTimeout(reload);
      reload = setTimeout(() => void load(), 400);
    } else if (event.type === 'analyses') {
      runs = runsBySession(event.analyses);
      if (loaded) renderList();
    } else if (event.type === 'scan') {
      renderScan();
      if (loaded && sessions.length && !scanBusy(event.scan)) offerTour(ctx, 'sessions', tourSteps);
    } else if (event.type === 'state') {
      renderConsent();
      renderScan();
    }
  });
  const timer = setInterval(renderList, 60_000);
  renderConsent();
  renderScan();
  void load();
  void loadConcurrency();
  return () => {
    off();
    clearTimeout(reload);
    clearInterval(timer);
    stopTour('sessions');
  };
};

import {
  AGENT_FORMATS,
  AGENT_NAMES,
  scanBusy,
  type AgentFormat,
  type AgentModelsResult,
  type ConfigOption,
  type ConfigView,
  type ConsentState,
  type HealthEntry,
  type ScanProgress,
} from '../../shared/protocol.js';
import { api } from '../api.js';
import type { AppContext, Page } from '../app.js';
import { availabilityTest } from '../connectivity.js';
import { h, modal, relative, replace, stamp, toast } from '../dom.js';
import { BUILT_IN, resolveRow, rowOf } from '../agent-table.js';
import { clientName } from '../agents.js';
import { agentAction, healthButton, recheck, recheckAll } from '../health.js';
import { localized, num, t, tp } from '../i18n.js';
import { icon } from '../icons.js';
import { FORMAT_LOGOS, logo, type LogoName } from '../logos.js';
import { localOptions } from '../options.js';
import { offerTour, resetTours, startTour, stopTour, type TourStep } from '../tour.js';
import { addSession } from './add-session.js';
import { providerRows } from './providers.js';
import { openSettings } from './settings.js';
import { SOURCES, openSources } from './sources.js';
import { scanHost } from './ssh.js';

type Steps = readonly (readonly [step: string, command: string])[];

/** Agents that can run analyses, by their configuration ids, and how to log in to each. */
const ENGINES: Readonly<
  Record<
    string,
    {
      readonly name: string;
      readonly logo: LogoName;
      readonly login?: Steps;
    }
  >
> = localized(() => ({
  claude: {
    name: 'Claude Code',
    logo: 'claude-code',
    login: [[t('sessions.home.run'), 'claude auth login']],
  },
  codex: {
    name: 'Codex',
    logo: 'codex',
    login: [[t('sessions.home.run'), 'codex login']],
  },
  pi: {
    name: 'Pi',
    logo: 'pi',
    login: [
      [t('sessions.home.run'), 'pi'],
      [t('sessions.home.thenType'), '/login'],
    ],
  },
  cursor: {
    name: 'Cursor',
    logo: 'cursor',
    login: [[t('sessions.home.run'), 'npx agent-sdk login']],
  },
  codebuddy: {
    name: 'CodeBuddy',
    logo: 'codebuddy',
    login: [
      [t('sessions.home.run'), 'codebuddy'],
      [t('sessions.home.thenType'), '/login'],
    ],
  },
  antigravity: {
    name: 'Antigravity',
    logo: 'antigravity',
    login: [[t('sessions.home.run'), 'agy']],
  },
}));

/** The folders a scan reads for every agent, and where it keeps what it converts. */
function showScope(ctx: AppContext) {
  const roots = ctx.state.scanRoots;
  const dialog = modal(
    h(
      'div',
      { class: 'scope' },
      h('p', { class: 'scope-intro' }, t('sessions.home.scopeIntro')),
      h(
        'dl',
        { class: 'scope-list' },
        AGENT_FORMATS.map((f) => [
          h(
            'dt',
            null,
            AGENT_NAMES[f],
            h(
              'button',
              {
                type: 'button',
                class: 'link scope-edit',
                title: t('sessions.home.editTitle', { name: AGENT_NAMES[f] }),
                onclick: () => {
                  dialog.close();
                  openSources(ctx, f);
                },
              },
              t('sessions.home.edit'),
            ),
          ),
          h(
            'dd',
            null,
            (roots[f] ?? []).map((root) => h('code', null, root)),
          ),
        ]),
        h('dt', null, t('sessions.sources.keptIn')),
        h('dd', null, h('code', null, `${ctx.state.workDirectory}/sessions`)),
        h('dt', null, t('sessions.home.remoteKeptIn')),
        h('dd', null, h('code', null, `${ctx.state.workDirectory}/remote/<host>`)),
      ),
      h('p', { class: 'scope-note' }, t('sessions.home.scopeNote')),
      h(
        'div',
        { class: 'modal-actions' },
        h(
          'button',
          { class: 'button primary', onclick: () => dialog.close() },
          t('sessions.home.gotIt'),
        ),
      ),
    ),
    { title: t('sessions.home.scope') },
  );
}

/** Isometric plates with blocks on top, wired to a few nodes: a goal tree being built. */
function illustration(): SVGSVGElement {
  const pts = (...xy: number[]) => xy.reduce((s, v, i) => s + (i % 2 ? ',' : i ? ' ' : '') + v, '');
  const plate = (cx: number, cy: number, w: number, t: number) =>
    `<polygon class="side-l" points="${pts(cx - w, cy, cx, cy + w / 2, cx, cy + w / 2 + t, cx - w, cy + t)}"/>` +
    `<polygon class="side-r" points="${pts(cx, cy + w / 2, cx + w, cy, cx + w, cy + t, cx, cy + w / 2 + t)}"/>` +
    `<polygon class="top" points="${pts(cx, cy - w / 2, cx + w, cy, cx, cy + w / 2, cx - w, cy)}"/>`;
  const block = (x: number, y: number, s: number, height: number, tone: string) => {
    const top = y - height;
    return (
      `<g class="block ${tone}">` +
      `<polygon class="l" points="${pts(x - s, top, x, top + s / 2, x, y + s / 2, x - s, y)}"/>` +
      `<polygon class="r" points="${pts(x, top + s / 2, x + s, top, x + s, y, x, y + s / 2)}"/>` +
      `<polygon class="t" points="${pts(x, top - s / 2, x + s, top, x, top + s / 2, x - s, top)}"/>` +
      '</g>'
    );
  };
  const spark = (x: number, y: number) =>
    `<path class="spark" d="M${x - 4} ${y}h8M${x} ${y - 4}v8"/>`;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'hero-art');
  svg.setAttribute('viewBox', '0 0 460 280');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML =
    '<g class="wires">' +
    '<path d="M112 190 72 210H30"/><path d="M348 190l42 21 34-17"/>' +
    '<path d="M262 238l38 19h44"/><path d="M348 140l40-20h26"/><path d="M171 110l-32-16h-22"/>' +
    '</g>' +
    block(22, 211, 8, 4, 'mint') +
    block(430, 192, 8, 4, 'lilac') +
    block(352, 257, 8, 4, 'mint') +
    block(422, 120, 8, 4, 'lilac') +
    block(110, 94, 8, 4, 'lilac') +
    '<g class="plates">' +
    [185, 170, 155, 140].map((cy) => plate(230, cy, 118, 7)).join('') +
    '</g>' +
    block(275, 132, 18, 6, 'mint') +
    block(214, 128, 22, 26, 'lilac') +
    block(185, 145, 18, 6, 'mint') +
    block(248, 147, 22, 26, 'lilac') +
    spark(92, 150) +
    spark(304, 42) +
    spark(420, 252) +
    spark(46, 70);
  return svg;
}

/**
 * The commands that install or log in to an agent, then a check that picks the result up.
 * `failure` says why installing from the page did not work.
 */
function showSteps(
  entry: HealthEntry,
  name: string,
  action: 'install' | 'login',
  steps: Steps,
  failure?: string,
) {
  const dialog = modal(
    h(
      'div',
      { class: 'login-help' },
      failure && h('p', { class: 'login-failure' }, failure),
      h(
        'p',
        { class: 'muted' },
        failure ? t('sessions.home.runYourself') : t('sessions.home.inTerminal'),
      ),
      h(
        'ol',
        { class: 'login-steps' },
        steps.map(([step, command]) => h('li', null, step, ' ', h('code', null, command))),
      ),
      h(
        'p',
        { class: 'muted small' },
        action === 'install'
          ? t('sessions.home.afterInstall', { name })
          : t('sessions.home.afterLogin'),
      ),
      h(
        'div',
        { class: 'modal-actions' },
        h('button', { class: 'button', onclick: () => dialog.close() }, t('common.close')),
        h(
          'button',
          {
            class: 'button primary',
            onclick: () => {
              recheck(entry);
              dialog.close();
            },
          },
          icon('refresh-cw'),
          t('sessions.home.checkAgain'),
        ),
      ),
    ),
    {
      title:
        action === 'install'
          ? t('sessions.home.installTitle', { name })
          : t('sessions.home.loginTitle', { name }),
    },
  );
}

/** Under an agent's name: what fixes it, run by the service when it can. */
function engineAction(ctx: AppContext, entry: HealthEntry, name: string, login: Steps | undefined) {
  const button = (label: string, title: string, onclick: () => void, more = false) =>
    h(
      'button',
      { type: 'button', class: 'home-link engine-help', title, onclick },
      label,
      more && icon('chevron-right'),
    );
  if (entry.state === 'missing' && entry.install) {
    const command = entry.install;
    return button(
      t('sessions.home.install'),
      t('sessions.home.installHint', { name, command }),
      () =>
        agentAction(ctx, entry, 'install', (failure) =>
          showSteps(entry, name, 'install', [[t('sessions.home.run'), command]], failure),
        ),
    );
  }
  if (entry.state === 'down' && entry.login) {
    const steps = login ?? [[t('sessions.home.run'), entry.login]];
    return button(
      t('sessions.home.login'),
      t('sessions.home.loginHint', { name, command: entry.login }),
      () =>
        agentAction(ctx, entry, 'login', (failure) =>
          showSteps(entry, name, 'login', steps, failure),
        ),
    );
  }
  if (entry.state === 'down' && login)
    return button(
      t('sessions.home.howLogin'),
      t('sessions.home.howLoginTitle', { name }),
      () => showSteps(entry, name, 'login', login),
      true,
    );
  if (entry.state === 'signing-in')
    return h(
      'span',
      { class: 'engine-helps' },
      entry.signInUrl &&
        h(
          'a',
          {
            class: 'home-link engine-help',
            href: entry.signInUrl,
            target: '_blank',
            rel: 'noopener noreferrer',
            title: t('sessions.home.signInTitle'),
          },
          t('sessions.home.signIn'),
          icon('chevron-right'),
        ),
      button(t('sessions.start.cancel'), t('sessions.home.cancelSignIn', { name }), () =>
        agentAction(ctx, entry, 'cancel', (failure) => toast(failure, 'error')),
      ),
    );
  return undefined;
}

function engineRow(
  ctx: AppContext,
  option: ConfigOption,
  entry: HealthEntry | undefined,
): HTMLElement {
  const known = ENGINES[option.id];
  const name = known?.name ?? option.label;
  return h(
    'div',
    { class: entry ? 'engine-row' : 'engine-row unchecked', title: option.description },
    h(
      'span',
      { class: 'engine-badge' },
      known ? logo(known.logo) : option.id.slice(0, 2).toUpperCase(),
    ),
    h(
      'span',
      { class: 'engine-text' },
      h('span', { class: 'engine-name' }, name),
      entry && engineAction(ctx, entry, name, known?.login),
    ),
    h(
      'span',
      { class: 'engine-status' },
      entry
        ? healthButton(entry)
        : h(
            'span',
            {
              class: 'health-state',
              title: t('sessions.home.noCheckTitle'),
            },
            t('sessions.home.noCheck'),
          ),
    ),
  );
}

/** Where a first visit lands: scanning, adding one file, and what analyses can run on. */
export const homePage: Page = (container, ctx) => {
  /** Set by a scan started here, which then opens the sessions it found. */
  let scanning = false;
  let config: ConfigView | undefined;
  let disposed = false;
  const nativeDefaults = new Map<string, string | null>();
  const probingDefaults = new Set<string>();
  const total = () => Object.values(ctx.state.sessionCounts).reduce((sum, n) => sum + (n ?? 0), 0);
  const added = () => ctx.navigate('#/sessions');

  const scanButton = h(
    'button',
    {
      class: 'button hero-primary',
      title: t('sessions.home.scanTitle'),
      onclick: () => void scan(),
    },
    icon('scan-line'),
    t('sessions.home.scan'),
  );
  const hostButton = h(
    'button',
    {
      type: 'button',
      class: 'hero-link',
      title: t('sessions.home.hostTitle'),
      onclick: () =>
        scanHost(ctx, (progress) => {
          scanning = true;
          ctx.state = { ...ctx.state, scan: progress };
          renderStatus();
        }),
    },
    icon('server'),
    t('sessions.home.scanHost'),
  );
  const importButton = h(
    'button',
    {
      class: 'button hero-ghost',
      title: t('sessions.home.importTitle'),
      onclick: () => addSession(added),
    },
    icon('file-text'),
    t('sessions.home.import'),
  );
  const status = h('div', { class: 'hero-status', 'aria-live': 'polite' });
  const sourceGrid = h('div', { class: 'tiles' });
  const agentList = h('div', { class: 'engine-list' });
  const agentSummary = h('p', { class: 'home-lead' });
  const defaultCard = h('div', { class: 'setup-current' });
  const providerSummary = h('p', { class: 'home-lead' });
  const providerList = h('div', { class: 'engine-list' });
  const testButton = h(
    'button',
    {
      type: 'button',
      class: 'button small home-test',
      title: t('sessions.home.availabilityTitle'),
      onclick: () => availabilityTest(),
    },
    icon('plug'),
    t('sessions.home.availability'),
  );
  const guideButton = h(
    'button',
    {
      type: 'button',
      class: 'home-link home-manual',
      title: t('sessions.home.guideTitle'),
      onclick: () => {
        resetTours(ctx);
        startTour(ctx, 'home', tourSteps());
      },
    },
    icon('circle-help'),
    t('sessions.home.guide'),
  );
  const agentsCard = h(
    'section',
    {
      class: 'home-side',
      title: t('sessions.home.agentsTitle'),
    },
    h(
      'div',
      { class: 'home-head' },
      h('h3', null, t('sessions.home.agents')),
      h('span', { class: 'grow' }),
      h(
        'button',
        {
          type: 'button',
          class: 'home-link',
          title: t('sessions.home.recheckTitle'),
          onclick: () => recheckAll(),
        },
        icon('refresh-cw'),
        t('sessions.home.checkAgain'),
      ),
    ),
    agentSummary,
    agentList,
  );
  const setupCard = h(
    'section',
    {
      class: 'home-side',
      title: t('sessions.home.setupTitle'),
    },
    h(
      'div',
      { class: 'home-head' },
      h('h3', null, t('sessions.home.setup')),
      h('span', { class: 'grow' }),
      h(
        'button',
        {
          type: 'button',
          class: 'home-link',
          title: t('sessions.home.configureTitle'),
          onclick: () => openSettings(ctx, 'settings-agents'),
        },
        icon('settings'),
        t('sessions.home.configure'),
      ),
    ),
    defaultCard,
    h('h4', { class: 'home-subhead' }, t('sessions.home.providers')),
    providerSummary,
    providerList,
    testButton,
  );
  const setup = h('aside', { class: 'home-rail' }, agentsCard, setupCard);

  const tourSteps = (): TourStep[] => [
    {
      title: t('sessions.home.tour.welcome'),
      text: t('sessions.home.tour.welcomeText'),
    },
    {
      target: () => scanButton,
      title: t('sessions.home.tour.scan'),
      text: t('sessions.home.tour.scanText'),
    },
    {
      target: () => importButton,
      title: t('sessions.home.tour.import'),
      text: t('sessions.home.tour.importText'),
    },
    {
      target: () => hostButton,
      title: t('sessions.home.tour.host'),
      text: t('sessions.home.tour.hostText'),
    },
    {
      target: () => sourceGrid,
      title: t('sessions.home.tour.sources'),
      text: t('sessions.home.tour.sourcesText'),
    },
    {
      target: () => setup,
      title: t('sessions.home.tour.setup'),
      text: t('sessions.home.tour.setupText'),
    },
    {
      target: () => document.querySelector('.top-actions [data-tour="settings"]'),
      title: t('sessions.home.tour.settings'),
      text: t('sessions.home.tour.settingsText'),
    },
    {
      target: () => guideButton,
      title: t('sessions.home.tour.guide'),
      text: t('sessions.home.tour.guideText'),
    },
  ];

  container.append(
    h(
      'section',
      { class: 'hero' },
      h(
        'div',
        { class: 'hero-copy' },
        h('div', { class: 'hero-eyebrow' }, t('sessions.home.eyebrow')),
        h('h1', null, t('sessions.home.heading')),
        h('p', { class: 'hero-lead' }, t('sessions.home.lead1'), h('br'), t('sessions.home.lead2')),
        h('div', { class: 'buttons' }, scanButton, importButton),
        h('div', { class: 'hero-alt' }, t('sessions.home.onServer'), hostButton),
        status,
      ),
      illustration(),
    ),
    h(
      'div',
      { class: 'home-columns' },
      h(
        'section',
        { class: 'home-section' },
        h(
          'div',
          { class: 'home-head' },
          h('h2', null, t('sessions.home.sources')),
          h('span', { class: 'count-chip' }, AGENT_FORMATS.length),
          h('span', { class: 'grow' }),
          h(
            'button',
            {
              type: 'button',
              class: 'home-link',
              title: t('sessions.home.scopeTitle'),
              onclick: () => showScope(ctx),
            },
            icon('shield-check'),
            t('sessions.home.viewScope'),
          ),
        ),
        h('p', { class: 'home-lead' }, t('sessions.home.sourcesLead')),
        sourceGrid,
        guideButton,
      ),
      setup,
    ),
  );

  function openAgentSessions(f: AgentFormat) {
    if ((ctx.state.sessionCounts[f] ?? 0) <= 0) {
      toast(
        scanBusy(ctx.state.scan)
          ? t('shell.nothing.scanning')
          : t('sessions.home.noAgentSessions', { name: AGENT_NAMES[f] }),
      );
      return;
    }
    ctx.navigate(`#/sessions/${encodeURIComponent(f)}`);
  }

  function renderSources() {
    replace(
      sourceGrid,
      AGENT_FORMATS.map((f) => {
        const count = ctx.state.sessionCounts[f];
        const custom =
          JSON.stringify(ctx.state.scanRoots[f]) !== JSON.stringify(ctx.state.defaultScanRoots[f]);
        return h(
          'div',
          { class: 'tile source' },
          h(
            'button',
            {
              type: 'button',
              class: 'tile-main',
              title: t('sessions.home.tileOpenTitle', { name: AGENT_NAMES[f] }),
              onclick: () => openAgentSessions(f),
            },
            h(
              'span',
              { class: 'tile-head' },
              h('span', { class: 'tile-icon brand' }, logo(FORMAT_LOGOS[f])),
              h(
                'span',
                { class: 'tile-text' },
                h('span', { class: 'tile-name' }, AGENT_NAMES[f]),
                h(
                  'span',
                  { class: 'tile-sub' },
                  custom ? t('sessions.home.customFolders') : SOURCES[f].what,
                ),
              ),
            ),
            h(
              'span',
              {
                class: 'tile-count',
                title: tp('sessions.home.inListOne', 'sessions.home.inListOther', count ?? 0),
              },
              num(count ?? 0),
              h(
                'small',
                null,
                count === 1 ? t('sessions.home.unitOne') : t('sessions.home.unitOther'),
              ),
            ),
          ),
          h(
            'span',
            { class: 'tile-actions' },
            h(
              'button',
              {
                type: 'button',
                class: 'tile-action',
                title: t('sessions.home.tileTitle', { name: AGENT_NAMES[f] }),
                'aria-label': t('sessions.home.editTitle', { name: AGENT_NAMES[f] }),
                onclick: () => openSources(ctx, f),
              },
              icon('settings'),
            ),
          ),
        );
      }),
    );
  }

  function renderStatus() {
    const s = ctx.state.scan;
    scanButton.disabled = hostButton.disabled = scanBusy(s);
    const open = h(
      'a',
      { href: '#/sessions', title: t('sessions.home.openTitle') },
      t('sessions.home.open'),
    );
    if (s.state === 'copying')
      replace(
        status,
        h('span', { class: 'spinner' }),
        s.copy
          ? t('sessions.home.copying', {
              host: s.target,
              done: num(s.copy.files),
              total: num(s.copy.total),
            })
          : t('sessions.home.listing', { host: s.target }),
      );
    else if (s.state === 'discovering')
      replace(
        status,
        h('span', { class: 'spinner' }),
        s.target
          ? t('sessions.home.lookingOn', { host: s.target, n: num(s.found) })
          : t('sessions.home.looking', { n: num(s.found) }),
      );
    else if (s.state === 'converting')
      replace(
        status,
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
    else if (s.state === 'failed')
      replace(
        status,
        h(
          'span',
          { class: 'warn' },
          t(s.target ? 'sessions.home.scanFailedOn' : 'sessions.home.scanFailed', {
            host: s.target,
            error: s.error ?? t('sessions.home.unknownError'),
          }),
        ),
      );
    else if (total())
      replace(
        status,
        tp('sessions.home.listOne', 'sessions.home.listOther', total()),
        s.finishedAt &&
          h(
            'span',
            { title: stamp(s.finishedAt) },
            t('sessions.home.scanned', { when: relative(s.finishedAt) }),
          ),
        ' · ',
        open,
      );
    else if (s.state === 'done') replace(status, t('sessions.home.noneFound'));
    else status.replaceChildren();
  }

  function renderEngines() {
    const health = ctx.state.health;
    const agents: readonly ConfigOption[] =
      config?.options.agents ??
      health
        .filter((e) => e.kind === 'agent')
        .map((e) => ({ id: e.id, label: e.id, description: '' }));
    const agentEntries = agents.map((a) => ({
      option: a,
      entry: health.find((e) => e.kind === 'agent' && e.id === a.id),
    }));
    replace(
      agentList,
      agentEntries.map(({ option, entry }) => engineRow(ctx, option, entry)),
    );
    const directReady = agentEntries.filter(({ entry }) => entry?.state === 'ok').length;
    const unchecked = agentEntries.filter(({ entry }) => !entry).length;
    const totalChecked = agents.length - unchecked;
    agentSummary.textContent =
      t('sessions.home.agentsReady', {
        ready: num(directReady),
        total: num(totalChecked),
      }) + (unchecked ? t('sessions.home.unchecked', { n: num(unchecked) }) : '');

    const resolvedDefault = resolveRow(rowOf(config?.agent), BUILT_IN);
    const agentLabel = clientName(resolvedDefault.client);
    const targetHeadline = resolvedDefault.provider
      ? t('sessions.home.currentProvider', {
          provider: resolvedDefault.provider,
          agent: agentLabel,
        })
      : t('sessions.home.currentLocal', { agent: agentLabel });
    const defaultAgentEntry = !resolvedDefault.provider
      ? health.find((e) => e.kind === 'agent' && e.id === resolvedDefault.client)
      : undefined;
    const probedModel =
      defaultAgentEntry?.defaultModel ?? nativeDefaults.get(resolvedDefault.client) ?? undefined;
    if (
      !resolvedDefault.provider &&
      !resolvedDefault.model &&
      !probedModel &&
      defaultAgentEntry?.state === 'ok' &&
      !nativeDefaults.has(resolvedDefault.client) &&
      !probingDefaults.has(resolvedDefault.client)
    ) {
      const client = resolvedDefault.client;
      probingDefaults.add(client);
      void api
        .post<AgentModelsResult>('/api/config/agent-models', { client })
        .then(
          (res) => {
            const found =
              res.defaultModel ?? res.models.find((m) => m.isDefault && m.id !== 'default')?.id;
            nativeDefaults.set(client, found && found !== 'default' ? found : null);
          },
          () => {
            nativeDefaults.set(client, null);
          },
        )
        .finally(() => {
          probingDefaults.delete(client);
          if (!disposed) renderEngines();
        });
    }
    const modelText = resolvedDefault.model
      ? resolvedDefault.model
      : probedModel
        ? t('shell.table.defaultModelNamed', { model: probedModel })
        : t('shell.agents.defaultModel');
    const effortText =
      resolvedDefault.effort &&
      (config
        ? (localOptions(config)
            .efforts.find((e) => e.id === resolvedDefault.effort)
            ?.label.toLowerCase() ?? resolvedDefault.effort)
        : resolvedDefault.effort);
    const targetDetails = [
      modelText,
      effortText && t('shell.agents.effort', { effort: effortText }),
    ]
      .filter(Boolean)
      .join(' · ');
    replace(
      defaultCard,
      h('span', { class: 'setup-current-label' }, t('sessions.home.currentDefault')),
      h('span', { class: 'setup-current-main' }, targetHeadline),
      h('span', { class: 'setup-current-sub mono' }, targetDetails),
    );

    const providers = config?.providers ?? [];
    const providersReady = providers.filter(
      (p) => health.find((e) => e.kind === 'provider' && e.id === p.name)?.state === 'ok',
    ).length;
    providerSummary.textContent = providers.length
      ? t('sessions.home.providersReady', {
          ready: num(providersReady),
          total: num(providers.length),
        })
      : t('sessions.home.noProviders');
    replace(
      providerList,
      config &&
        providerRows(config, health, (next) => {
          config = next;
          renderEngines();
        }),
    );
  }

  async function scan() {
    try {
      if (!ctx.state.consent.granted) {
        const consent = await api.post<ConsentState>('/api/consent', { granted: true });
        ctx.state = { ...ctx.state, consent };
      }
      scanning = true;
      ctx.state = { ...ctx.state, scan: await api.post<ScanProgress>('/api/sessions/scan') };
      renderStatus();
    } catch (error) {
      toast((error as Error).message, 'error');
    }
  }

  const loadConfig = () =>
    api.get<ConfigView>('/api/config').then(
      (view) => {
        config = view;
        renderEngines();
      },
      (error: unknown) => toast((error as Error).message, 'error'),
    );

  const off = ctx.on((event) => {
    if (event.type === 'scan') {
      renderStatus();
      // Once discovery ends the list has its sessions, which convert on the Sessions page.
      const listed = event.scan.state === 'converting' || event.scan.state === 'done';
      if (scanning && listed && total()) {
        scanning = false;
        ctx.navigate('#/sessions');
      }
    } else if (event.type === 'sessions') {
      renderSources();
      renderStatus();
    } else if (event.type === 'health') {
      nativeDefaults.clear();
      renderEngines();
    } else if (event.type === 'config') void loadConfig();
    else if (event.type === 'state') {
      renderSources();
      renderStatus();
      renderEngines();
    }
  });
  const timer = setInterval(renderStatus, 60_000);
  renderSources();
  renderStatus();
  renderEngines();
  void loadConfig();
  const guide = setTimeout(() => offerTour(ctx, 'home', tourSteps), 400);
  return () => {
    disposed = true;
    off();
    clearInterval(timer);
    clearTimeout(guide);
    stopTour('home');
  };
};

import type { HealthEntry, HealthTarget } from '../shared/protocol.js';
import { api, type Connection } from './api.js';
import type { AppContext } from './app.js';
import { h, relative, toast, type Child } from './dom.js';
import { t, type MessageKey } from './i18n.js';

const AGENT_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  cursor: 'Cursor',
  codebuddy: 'CodeBuddy',
  antigravity: 'Antigravity',
};

const STATE_KEYS: Readonly<
  Record<HealthEntry['state'], [agent: MessageKey, provider: MessageKey]>
> = {
  ok: ['shell.health.agent.ok', 'shell.health.provider.ok'],
  down: ['shell.health.agent.down', 'shell.health.provider.down'],
  missing: ['shell.health.agent.missing', 'shell.health.provider.missing'],
  unknown: ['shell.health.unknown', 'shell.health.unknown'],
  checking: ['shell.health.checking', 'shell.health.checking'],
  installing: ['shell.health.installing', 'shell.health.installing'],
  'signing-in': ['shell.health.signingIn', 'shell.health.signingIn'],
};

/** The state of an agent login or a provider, in lower case as it reads inside a sentence. */
const stateText = (e: Pick<HealthEntry, 'state' | 'kind'>) =>
  t(STATE_KEYS[e.state][e.kind === 'agent' ? 0 : 1]);

export const healthLabel = (e: HealthTarget) =>
  e.kind === 'agent' ? (AGENT_LABELS[e.id] ?? e.id) : e.id;

function title(e: HealthEntry): string {
  const when = e.checkedAt
    ? t(e.source === 'call' ? 'shell.health.seenInAnalysis' : 'shell.health.checked', {
        when: relative(e.checkedAt),
      })
    : '';
  return [
    t(e.kind === 'provider' ? 'shell.health.titleProvider' : 'shell.health.title', {
      name: healthLabel(e),
      state: stateText(e),
    }),
    e.detail && e.state !== 'checking' ? e.detail + '.' : '',
    when,
    t('shell.health.clickToCheck'),
  ]
    .filter(Boolean)
    .join(' ');
}

/** Rechecks one agent or provider; the result arrives as a `health` event. */
export function recheck(target: HealthTarget) {
  void api
    .post('/api/health', { kind: target.kind, id: target.id })
    .catch((error: Error) => toast(error.message, 'error'));
}

const BUSY: ReadonlySet<HealthEntry['state']> = new Set(['installing', 'signing-in', 'checking']);

/**
 * Installs an agent, signs in to it on this computer, or cancels a waiting sign-in. The service
 * answers at once; progress, the check that follows and a failure arrive as `health` events,
 * and `failed` gets what went wrong.
 */
export function agentAction(
  ctx: Pick<AppContext, 'on'>,
  target: HealthTarget,
  action: 'install' | 'login' | 'cancel',
  failed: (message: string) => void,
) {
  const same = (e: HealthEntry) => e.kind === target.kind && e.id === target.id;
  // Entries from before the service started the action are not its outcome.
  let begun = false;
  const settled = (health: readonly HealthEntry[]) => {
    const entry = health.find(same);
    if (!entry) return;
    if (BUSY.has(entry.state)) {
      begun = true;
      return;
    }
    if (!begun) return;
    off?.();
    if (entry.failed === action)
      failed(
        entry.detail ??
          t(action === 'install' ? 'shell.health.installFailed' : 'shell.health.loginFailed'),
      );
  };
  const off =
    action === 'cancel'
      ? undefined
      : ctx.on((event) => {
          if (event.type === 'health') settled(event.health);
        });
  api.post<readonly HealthEntry[]>(`/api/health/${action}`, { id: target.id }).then(
    (health) => {
      const entry = health.find(same);
      if (entry && BUSY.has(entry.state)) begun = true;
    },
    (error: Error) => {
      off?.();
      failed(error.message);
    },
  );
}

/** Rechecks every agent and provider. */
export function recheckAll() {
  void api.post('/api/health', {}).catch((error: Error) => toast(error.message, 'error'));
}

export type Status = { readonly label: string; readonly light: string };

/**
 * One status for the header: connected once the service answers and an agent login or a
 * provider works; `No model access` while the service answers but nothing can call a model.
 * Without `entries`, as in the temporary viewer, only the service counts.
 */
export function overallStatus(
  connection: Connection,
  entries: readonly HealthEntry[] | undefined,
): Status {
  if (connection === 'unauthorized') return { label: t('shell.status.expired'), light: 'down' };
  if (connection === 'offline') return { label: t('shell.status.disconnected'), light: 'down' };
  if (!entries || entries.some((e) => e.state === 'ok'))
    return { label: t('shell.status.connected'), light: 'ok' };
  if (!entries.length || entries.some((e) => e.state === 'checking'))
    return { label: t('shell.status.checking'), light: 'checking' };
  return { label: t('shell.status.noModel'), light: 'warn' };
}

/** The header status's tooltip: the service, then each agent login and provider. */
export function statusTooltip(
  connection: Connection,
  entries: readonly HealthEntry[] | undefined,
): Child[] {
  const connected = connection === 'open';
  const row = (name: string, state: string, light: string) =>
    h(
      'div',
      { class: 'tip-row' },
      h('span', { class: 'tip-name' }, name),
      h('span', null, state),
      h('span', { class: `light ${light}` }),
    );
  const group = (kind: HealthEntry['kind'], heading: string) => {
    const of = (entries ?? []).filter((e) => e.kind === kind);
    return (
      of.length > 0 && [
        h('div', { class: 'tip-group' }, heading),
        ...of.map((e) => row(healthLabel(e), stateText(e), e.state)),
      ]
    );
  };
  const status = overallStatus(connection, entries);
  return [
    h('b', null, status.label),
    h(
      'div',
      { class: 'tip-rows' },
      row(
        t('shell.status.service'),
        connected
          ? t('shell.status.serviceConnected')
          : connection === 'unauthorized'
            ? t('shell.status.serviceExpired')
            : t('shell.status.serviceDown'),
        connected ? 'ok' : 'down',
      ),
      connected && group('agent', t('shell.status.agentLogins')),
      connected && group('provider', t('shell.status.providers')),
    ),
    h(
      'span',
      null,
      connection === 'unauthorized'
        ? t('shell.status.tipExpired')
        : connection === 'offline'
          ? t('shell.status.tipOffline')
          : !entries
            ? t('shell.status.tipViewer')
            : status.light === 'warn'
              ? t('shell.status.tipNoModel')
              : t('shell.health.clickToCheck'),
    ),
  ];
}

/** The light and state of one agent login or provider; a click checks it again. */
export function healthButton(e: HealthEntry): HTMLElement {
  const state = stateText(e);
  return h(
    'button',
    {
      type: 'button',
      class: 'health-state',
      'data-state': e.state,
      title: title(e),
      onmouseenter: (event: Event) => ((event.currentTarget as HTMLElement).title = title(e)),
      onclick: () => recheck(e),
    },
    h('span', { class: `light ${e.state}` }),
    state.charAt(0).toUpperCase() + state.slice(1),
  );
}

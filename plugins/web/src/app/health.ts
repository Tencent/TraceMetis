import type { HealthEntry, HealthTarget } from '../shared/protocol.js';
import { api, type Connection } from './api.js';
import type { AppContext } from './app.js';
import { h, relative, toast, type Child } from './dom.js';

const AGENT_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
};

const STATE_TEXT: Readonly<Record<HealthEntry['state'], [agent: string, provider: string]>> = {
  ok: ['logged in', 'reachable'],
  down: ['not logged in', 'not reachable'],
  missing: ['not installed', 'not configured'],
  unknown: ['not checked yet', 'not checked yet'],
  checking: ['checking…', 'checking…'],
  installing: ['installing…', 'installing…'],
  'signing-in': ['signing in…', 'signing in…'],
};

export const healthLabel = (e: HealthTarget) =>
  e.kind === 'agent' ? (AGENT_LABELS[e.id] ?? e.id) : e.id;

function title(e: HealthEntry): string {
  const state = STATE_TEXT[e.state][e.kind === 'agent' ? 0 : 1];
  const when = e.checkedAt
    ? `${e.source === 'call' ? 'Seen in an analysis' : 'Checked'} ${relative(e.checkedAt)}.`
    : '';
  return [
    `${healthLabel(e)}${e.kind === 'provider' ? ' (provider)' : ''}: ${state}.`,
    e.detail && e.state !== 'checking' ? e.detail + '.' : '',
    when,
    'Click to check again.',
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
    if (entry.failed === action) failed(entry.detail ?? `The ${action} did not work`);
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
  if (connection === 'unauthorized') return { label: 'Access expired', light: 'down' };
  if (connection === 'offline') return { label: 'Disconnected', light: 'down' };
  if (!entries || entries.some((e) => e.state === 'ok')) return { label: 'Connected', light: 'ok' };
  if (!entries.length || entries.some((e) => e.state === 'checking'))
    return { label: 'Checking…', light: 'checking' };
  return { label: 'No model access', light: 'warn' };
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
        ...of.map((e) =>
          row(healthLabel(e), STATE_TEXT[e.state][kind === 'agent' ? 0 : 1], e.state),
        ),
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
        'TraceMetis service',
        connected
          ? 'connected'
          : connection === 'unauthorized'
            ? 'access expired'
            : 'not reachable',
        connected ? 'ok' : 'down',
      ),
      connected && group('agent', 'Agent logins'),
      connected && group('provider', 'Providers'),
    ),
    h(
      'span',
      null,
      connection === 'unauthorized'
        ? 'The service no longer accepts this page’s access token. Open the address that tracemetis web printed in your terminal again.'
        : connection === 'offline'
          ? 'The service may have stopped, or the network is down; run tracemetis web again.'
          : !entries
            ? 'This viewer stops when its analysis ends.'
            : status.light === 'warn'
              ? 'Sign in to an agent, or add a provider on the home page or in Settings. Click to check again.'
              : 'Click to check again.',
    ),
  ];
}

/** The light and state of one agent login or provider; a click checks it again. */
export function healthButton(e: HealthEntry): HTMLElement {
  const state = STATE_TEXT[e.state][e.kind === 'agent' ? 0 : 1];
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

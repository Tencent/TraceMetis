import type { HealthEntry } from '../shared/protocol.js';
import type { Connection } from './api.js';
import { t } from './i18n.js';

/** Agents that can execute requests against a configured custom LLM provider. */
export const PROVIDER_CAPABLE_AGENTS: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'pi',
  'codebuddy',
]);

export function isProviderReadyRunner(
  e: Pick<HealthEntry, 'kind' | 'id' | 'state' | 'runtime'>,
): boolean {
  if (e.kind !== 'agent' || !PROVIDER_CAPABLE_AGENTS.has(e.id)) return false;
  if (e.runtime === 'ready') return true;
  if (e.runtime === 'missing' || e.runtime === 'installing') return false;
  return e.state !== 'missing' && e.state !== 'installing';
}

export type Status = { readonly label: string; readonly light: string };

/**
 * One status for the header: connected once the service answers and either a direct agent is
 * ready or a reachable provider has a compatible ready runner; `No model access` otherwise.
 * Without `entries`, as in the temporary viewer, only the service counts.
 */
export function overallStatus(
  connection: Connection,
  entries: readonly HealthEntry[] | undefined,
): Status {
  if (connection === 'unauthorized') return { label: t('shell.status.expired'), light: 'down' };
  if (connection === 'offline') return { label: t('shell.status.disconnected'), light: 'down' };
  if (!entries) return { label: t('shell.status.connected'), light: 'ok' };
  const hasDirectAgent = entries.some((e) => e.kind === 'agent' && e.state === 'ok');
  const hasReachableProvider = entries.some((e) => e.kind === 'provider' && e.state === 'ok');
  const hasProviderRunner = entries.some(isProviderReadyRunner);
  if (hasDirectAgent || (hasReachableProvider && hasProviderRunner))
    return { label: t('shell.status.connected'), light: 'ok' };
  if (!entries.length || entries.some((e) => e.state === 'checking'))
    return { label: t('shell.status.checking'), light: 'checking' };
  return { label: t('shell.status.noModel'), light: 'warn' };
}

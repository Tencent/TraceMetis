import type {
  AgentSetting,
  ConfigView,
  ServiceProbe,
  ServiceProbeRequest,
  ServiceSettingInput,
  ServiceSettingView,
} from '../../shared/protocol.js';
import type { AnalysisProfile } from '../../shared/service.js';
import { api } from '../api.js';
import type { AppContext } from '../app.js';
import { h, replace, toast, type Child } from '../dom.js';
import { helpTip } from '../tooltip.js';

const SAVE_DELAY = 600;

export const settingText = (setting: AgentSetting | undefined) =>
  !setting || !Object.values(setting).some(Boolean)
    ? 'The service’s saved settings'
    : [
        setting.client ?? 'its default agent',
        setting.provider && `via ${setting.provider}`,
        setting.model,
        setting.effort && `· ${setting.effort} effort`,
      ]
        .filter(Boolean)
        .join(' ');

const profileLine = (p: AnalysisProfile) =>
  [
    settingText(p.agent) +
      (p.stages && Object.keys(p.stages).length
        ? `, ${Object.keys(p.stages).length} stage${Object.keys(p.stages).length > 1 ? 's' : ''} customized`
        : ''),
    p.description,
  ]
    .filter(Boolean)
    .join(' — ');

function addressProblem(url: string): string | undefined {
  if (!url.trim()) return undefined;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return 'The address starts with http:// or https://';
    if (parsed.username || parsed.password || parsed.search || parsed.hash)
      return 'The address takes no credentials, query or fragment';
  } catch {
    return 'Not an address, such as http://127.0.0.1:8766/api/v1/tracemetis';
  }
  return undefined;
}

/** The state of the service as a probe found it, with a link to its control panel. */
function probeStatus(probe: ServiceProbe | Error | 'checking' | undefined): Child {
  if (probe === undefined) return h('span', { class: 'muted' }, 'Not checked yet');
  if (probe === 'checking')
    return [h('span', { class: 'spinner' }), h('span', { class: 'muted' }, 'Asking the service…')];
  if (probe instanceof Error)
    return [h('span', { class: 'light down' }), h('span', { class: 'warn' }, probe.message)];
  const paused = probe.info.state === 'paused';
  return [
    h('span', { class: `light ${paused ? 'warn' : 'ok'}` }),
    h(
      'span',
      null,
      `TraceMetis ${probe.info.version} · ${paused ? 'paused: it takes no analyses until its control panel starts it' : 'running'} · ${probe.profiles.profiles.length} profile${probe.profiles.profiles.length === 1 ? '' : 's'}`,
    ),
    h(
      'a',
      {
        class: 'link',
        href: probe.panel,
        target: '_blank',
        rel: 'noopener noreferrer',
        title:
          'Opens the service’s control panel; it asks for the access token the service printed',
      },
      'Control panel',
    ),
  ];
}

/**
 * The Settings card of the analysis service: its address and token, whether new analyses use
 * it, and the profile they propose, from the profiles the service offers. It saves on its own.
 */
export function serviceSettings(ctx: AppContext, initial: ConfigView) {
  let view: ServiceSettingView = initial.service ?? { token: { kind: 'none' } };
  let url = view.url ?? '';
  let token = '';
  let clearToken = false;
  let profile = view.profile ?? '';
  let byDefault = view.default === true;
  let saved = '';
  let saving = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let probe: ServiceProbe | Error | 'checking' | undefined;
  let probed = '';

  const input = (): ServiceSettingInput => ({
    ...(url.trim() ? { url: url.trim() } : {}),
    token: token.trim()
      ? { kind: 'value', value: token.trim() }
      : clearToken
        ? { kind: 'none' }
        : { kind: 'keep' },
    ...(profile ? { profile } : {}),
    default: byDefault,
  });
  saved = JSON.stringify(input());

  const urlInput = h('input', {
    type: 'text',
    value: url,
    placeholder: 'http://127.0.0.1:8766/api/v1/tracemetis',
    spellcheck: 'false',
    autocomplete: 'off',
    'aria-label': 'Analysis service address',
  });
  const urlError = h('div', { class: 'field-error', hidden: true });
  const useLocal = h('button', { type: 'button', class: 'button quiet small', hidden: true });
  const tokenInput = h('input', {
    type: 'password',
    spellcheck: 'false',
    autocomplete: 'new-password',
    'aria-label': 'Access token',
  });
  const removeToken = h('button', { type: 'button', class: 'button quiet small' }, 'Remove');
  const tokenNote = h('div', { class: 'muted small' });
  const defaultChoices = h('div', { class: 'choices', role: 'radiogroup' });
  const status = h('div', { class: 'service-status', role: 'status' });
  const recheck = h('button', { type: 'button', class: 'button small' }, 'Check');
  const profileList = h('div', { class: 'service-profiles', role: 'radiogroup' });
  const saveNote = h('span', { class: 'muted small' });

  const probeRequest = (): ServiceProbeRequest => ({
    ...(url.trim() ? { url: url.trim() } : {}),
    token: input().token,
  });

  async function check() {
    if (!url.trim() || addressProblem(url)) {
      probe = undefined;
      render();
      return;
    }
    const asked = JSON.stringify(probeRequest());
    probed = asked;
    probe = 'checking';
    render();
    try {
      const found = await api.post<ServiceProbe>('/api/service/probe', probeRequest());
      if (probed === asked) probe = found;
    } catch (error) {
      if (probed === asked) probe = error as Error;
    }
    render();
  }

  async function persist() {
    clearTimeout(timer);
    timer = undefined;
    const sent = JSON.stringify(input());
    if (saving || sent === saved || addressProblem(url)) return;
    saving = true;
    render();
    try {
      const next = await api.put<ConfigView>('/api/config/service', input());
      view = next.service ?? { token: { kind: 'none' } };
      saved = sent;
      if (token.trim() || clearToken) {
        token = '';
        clearToken = false;
        tokenInput.value = '';
        saved = JSON.stringify(input());
      }
    } catch (error) {
      toast('Analysis service not saved: ' + (error as Error).message, 'error');
    } finally {
      saving = false;
      render();
    }
  }

  const changed = (probeAgain: boolean) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      void persist().then(() => (probeAgain ? check() : undefined));
    }, SAVE_DELAY);
    render();
  };

  urlInput.addEventListener('input', () => {
    url = urlInput.value;
    changed(true);
  });
  tokenInput.addEventListener('input', () => {
    token = tokenInput.value;
    clearToken = false;
    changed(true);
  });
  removeToken.addEventListener('click', () => {
    token = '';
    tokenInput.value = '';
    clearToken = true;
    changed(true);
  });
  useLocal.addEventListener('click', () => {
    if (!view.local) return;
    url = view.local.url;
    urlInput.value = url;
    changed(true);
  });
  recheck.addEventListener('click', () => void check());

  function render() {
    const problem = addressProblem(url);
    urlError.textContent = problem ?? '';
    urlError.hidden = !problem;
    const local = view.local;
    useLocal.hidden = !local || local.url === url.trim();
    if (local) {
      useLocal.textContent = 'Use the service of this computer';
      useLocal.title = `A service started with "tracemetis serve" listens at ${local.url}; its token is found by itself`;
    }
    const key = view.token;
    tokenInput.placeholder = clearToken
      ? 'No token'
      : key.kind === 'stored'
        ? `Stored (${key.hint}); type to replace it`
        : key.kind === 'env'
          ? `From $${key.name}; type to store one instead`
          : 'None';
    removeToken.hidden = clearToken || (key.kind === 'none' && !token);
    tokenNote.textContent =
      key.kind === 'env' && !key.present && !token && !clearToken
        ? `The environment variable ${key.name} is not set for TraceMetis.`
        : 'Printed by "tracemetis serve". A service of this computer lends its own token when none is set.';
    replace(
      defaultChoices,
      [
        {
          on: false,
          label: 'This computer',
          text: 'New analyses run here unless the start dialog chooses the service.',
        },
        {
          on: true,
          label: 'The analysis service',
          text: 'New analyses run on the service unless the start dialog chooses this computer.',
        },
      ].map((o) =>
        h(
          'button',
          {
            type: 'button',
            role: 'radio',
            class: `choice${byDefault === o.on ? ' on' : ''}`,
            'aria-checked': String(byDefault === o.on),
            disabled: o.on && !url.trim(),
            onclick: () => {
              byDefault = o.on;
              changed(false);
            },
          },
          h('b', null, o.label, !o.on && h('span', { class: 'chip' }, 'default')),
          h('span', null, o.text),
        ),
      ),
    );
    replace(status, probeStatus(url.trim() ? probe : undefined), url.trim() && recheck);
    recheck.disabled = probe === 'checking' || !!problem;
    const list =
      probe && typeof probe === 'object' && !(probe instanceof Error) ? probe.profiles : undefined;
    const missing = list && profile && !list.profiles.some((p) => p.name === profile);
    replace(
      profileList,
      list
        ? [
            missing &&
              h(
                'p',
                { class: 'warn small' },
                `The service offers no profile named ${profile}; new analyses would fail until another is chosen.`,
              ),
            [
              { name: '', text: `The profile the service uses by default, now ${list.default}` },
              ...list.profiles.map((p) => ({ name: p.name, text: profileLine(p) })),
            ].map((o) =>
              h(
                'button',
                {
                  type: 'button',
                  role: 'radio',
                  class: `service-profile${profile === o.name ? ' on' : ''}`,
                  'aria-checked': String(profile === o.name),
                  onclick: () => {
                    profile = o.name;
                    changed(false);
                  },
                },
                h('input', {
                  type: 'radio',
                  tabindex: '-1',
                  checked: profile === o.name,
                  'aria-hidden': 'true',
                }),
                h('b', null, o.name || 'Service default'),
                h('span', { class: 'muted' }, o.text),
              ),
            ),
          ]
        : h(
            'span',
            { class: 'muted small' },
            url.trim() ? 'The profiles show once the service answers.' : '',
          ),
    );
    saveNote.textContent = saving
      ? 'Saving…'
      : JSON.stringify(input()) !== saved
        ? 'Saving soon…'
        : '';
  }

  const field = (name: string, help: string, control: Child) =>
    h(
      'div',
      { class: 'field' },
      h('label', null, name, helpTip(help)),
      h('div', { class: 'control' }, control),
    );

  const element = h(
    'section',
    { class: 'card', id: 'settings-service', 'data-nav': 'Analysis service' },
    h('h2', null, 'Analysis service', ' ', saveNote),
    h(
      'p',
      { class: 'muted' },
      'Run analyses on a TraceMetis analysis service ("tracemetis serve"), here or on another computer, instead of on this computer’s agents. The service’s profile chooses the agents and models; the analysis page shows the tree as the service builds it.',
    ),
    field(
      'Address',
      'The API address the service printed, such as http://127.0.0.1:8766/api/v1/tracemetis. Empty turns the service off.',
      [h('div', { class: 'inline-field' }, urlInput, useLocal), urlError],
    ),
    field(
      'Access token',
      'Sent as a bearer token with every request to the service; stored in the configuration file.',
      [h('div', { class: 'inline-field' }, tokenInput, removeToken), tokenNote],
    ),
    field(
      'New analyses run on',
      'The start dialog proposes this; you can choose the other there.',
      defaultChoices,
    ),
    field('Service state', 'Whether the service answers at this address with this token.', status),
    field(
      'Profile',
      'The service’s profile new analyses propose; the start dialog can choose another.',
      profileList,
    ),
  );

  const off = ctx.on((event) => {
    if (event.type !== 'config' || saving || timer || JSON.stringify(input()) !== saved) return;
    void api.get<ConfigView>('/api/config').then((next) => {
      if (saving || timer || JSON.stringify(input()) !== saved) return;
      const before = JSON.stringify(view);
      view = next.service ?? { token: { kind: 'none' } };
      if (JSON.stringify(view) === before) return;
      url = view.url ?? '';
      urlInput.value = url;
      profile = view.profile ?? '';
      byDefault = view.default === true;
      saved = JSON.stringify(input());
      void check();
    });
  });

  render();
  void check();
  return {
    element,
    /** Saves an edit that waits, as the dialog closes. */
    close() {
      off();
      if (timer) void persist();
    },
  };
}

/**
 * The start dialog's choice between this computer and the analysis service, with the service's
 * profile. `changed` runs when the choice or what the service answers changes.
 */
export function serviceChoice(view: ConfigView, live: boolean, changed: () => void) {
  const settings = view.service;
  let remote = !live && settings?.default === true;
  let probe: ServiceProbe | Error | 'checking' = 'checking';
  const select = h('select', { 'aria-label': 'Analysis profile' });
  const status = h('div', { class: 'service-status' });
  const where = h('div', {
    class: 'segmented',
    role: 'radiogroup',
    'aria-label': 'Where to analyze',
  });
  const body = h('div', { class: 'start-service' });
  const note = h('p', { class: 'muted start-service-note' });

  const render = () => {
    replace(
      where,
      [
        {
          on: false,
          label: 'This computer',
          title: 'Run the analysis with the agents chosen below',
        },
        {
          on: true,
          label: 'Analysis service',
          title: live
            ? 'The analysis service analyzes complete logs; watching runs on this computer'
            : `Run the analysis on ${settings?.url ?? 'the analysis service'}`,
        },
      ].map((o) =>
        h(
          'button',
          {
            type: 'button',
            role: 'radio',
            class: remote === o.on ? 'on' : '',
            'aria-checked': String(remote === o.on),
            title: o.title,
            disabled: o.on && live,
            onclick: () => {
              remote = o.on;
              render();
              changed();
            },
          },
          o.label,
        ),
      ),
    );
    body.hidden = !remote;
    replace(status, probeStatus(probe));
    note.textContent = live
      ? 'Watching a running session happens on this computer.'
      : 'The profile chooses the agents and models; the output language and detail cards below still apply.';
  };

  const fill = (found: ServiceProbe) => {
    const wanted =
      settings?.profile && found.profiles.profiles.some((p) => p.name === settings.profile)
        ? settings.profile
        : found.profiles.default;
    replace(
      select,
      found.profiles.profiles.map((p) =>
        h(
          'option',
          { value: p.name, selected: p.name === wanted, title: profileLine(p) },
          `${p.name}${p.name === found.profiles.default ? ' (default)' : ''} — ${settingText(p.agent)}`,
        ),
      ),
    );
  };

  select.addEventListener('change', changed);
  body.append(h('div', { class: 'inline-field' }, h('b', null, 'Profile'), select), status, note);
  void api
    .post<ServiceProbe>('/api/service/probe', {})
    .then((found) => {
      probe = found;
      fill(found);
    })
    .catch((error: Error) => (probe = error))
    .finally(() => {
      render();
      changed();
    });
  render();

  return {
    element: h('div', null, where, body),
    /** The analyses run on the service. */
    remote: () => remote,
    profile: () => (remote && select.value ? select.value : undefined),
    /** Why they cannot start on the service now, when they would. */
    problem(): string | undefined {
      if (!remote) return undefined;
      if (probe === 'checking') return 'Asking the analysis service…';
      if (probe instanceof Error) return probe.message;
      if (probe.info.state === 'paused')
        return 'The analysis service is paused; start it in its control panel';
      if (!select.value) return 'The analysis service offers no profile';
      return undefined;
    },
  };
}

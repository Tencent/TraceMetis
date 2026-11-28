import type { AgentSetting, AnalysisStage, ConfigOption } from '../shared/protocol.js';
import {
  SERVICE_API_PATH,
  type AnalysisProfile,
  type ProfileList,
  type ProfileOptions,
  type ServiceAnalysis,
  type ServiceLogLine,
  type ServiceLogs,
  type ServiceStatus,
} from '../shared/service.js';
import {
  bytes,
  h,
  modal,
  plural,
  relative,
  replace,
  stamp,
  toast,
  type Child,
} from '../app/dom.js';

/** A failed request; `status` is 0 when the service did not answer. */
class PanelError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(SERVICE_API_PATH + path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new PanelError('The analysis service is not reachable', 0);
  }
  const value = (await response.json().catch(() => undefined)) as
    (T & { error?: { message?: string } }) | undefined;
  if (!response.ok)
    throw new PanelError(value?.error?.message ?? `HTTP ${response.status}`, response.status);
  return value as T;
}

const LOG_LINES = 1000;
const POLL_MS = 2000;
const STAGE_ORDER: readonly AnalysisStage[] = ['label', 'organize', 'name', 'present'];

function loginScreen(root: HTMLElement, reason: string) {
  const input = h('input', {
    type: 'password',
    placeholder: 'Access token',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-label': 'Access token',
  });
  const open = () => {
    const token = input.value.trim();
    if (token) location.href = '/?token=' + encodeURIComponent(token);
  };
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') open();
  });
  root.replaceChildren(
    h(
      'div',
      { class: 'screen' },
      h('div', { class: 'brand big' }, h('span', { class: 'logo' }), 'TraceMetis'),
      h('h1', null, 'Analysis service control panel'),
      h('p', null, reason),
      h(
        'p',
        null,
        'Open the control panel address that "tracemetis serve" printed, or paste the access token kept in <work-dir>/analysis-service/token.',
      ),
      h(
        'div',
        { class: 'inline-field panel-login' },
        input,
        h('button', { class: 'button primary', onclick: open }, 'Open'),
      ),
    ),
  );
  input.focus();
}

const settingText = (setting: AgentSetting | undefined, providers?: boolean) => {
  if (!setting || !Object.values(setting).some(Boolean)) return 'Saved settings';
  return [
    setting.client ?? 'default agent',
    providers !== false && setting.provider ? `via ${setting.provider}` : '',
    setting.model ?? '',
    setting.effort ? `· ${setting.effort}` : '',
  ]
    .filter(Boolean)
    .join(' ');
};

const STATE_LABELS: Record<string, string> = {
  queued: 'Queued',
  running: 'Running',
  watching: 'Watching',
  stopped: 'Stopped',
  complete: 'Complete',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

function uptime(since: string): string {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(since)) / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  return `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h`;
}

/** The analysis service's control panel: its state and log, its profiles and analyses. */
export async function mountPanel(root: HTMLElement) {
  let status: ServiceStatus;
  try {
    status = await call<ServiceStatus>('GET', '/service');
  } catch (error) {
    const e = error as PanelError;
    if (e.status === 401) loginScreen(root, 'This service needs its access token.');
    else
      root.replaceChildren(
        h(
          'div',
          { class: 'screen' },
          h('div', { class: 'brand big' }, h('span', { class: 'logo' }), 'TraceMetis'),
          h('h1', null, 'The analysis service is not reachable'),
          h('p', null, e.message),
        ),
      );
    return;
  }
  let profiles: ProfileList | undefined;
  let options: ProfileOptions | undefined;
  let analyses: readonly ServiceAnalysis[] = [];
  const lines: ServiceLogLine[] = [];
  let next = 0;
  let reachable = true;

  const light = h('span', { class: 'light' });
  const stateText = h('span');
  const toggle = h('button', { class: 'button', type: 'button' });
  const header = h(
    'header',
    { class: 'top' },
    h('span', { class: 'brand' }, h('span', { class: 'logo' }), 'TraceMetis'),
    h('span', { class: 'note' }, 'Analysis service'),
    h('span', { class: 'grow' }),
    h('span', { class: 'panel-state', role: 'status' }, light, stateText),
    toggle,
  );
  const serviceCard = h('section', { class: 'card panel-service' });
  const profileCard = h('section', { class: 'card panel-profiles' });
  const analysesCard = h('section', { class: 'card panel-analyses' });
  const logBody = h('div', { class: 'panel-log', role: 'log', 'aria-live': 'polite' });
  const follow = h('input', { type: 'checkbox', checked: true });
  const logCard = h(
    'section',
    { class: 'card panel-logs' },
    h(
      'div',
      { class: 'panel-card-head' },
      h('h2', null, 'Service log'),
      h('span', { class: 'grow' }),
      h('label', { class: 'check' }, follow, 'Follow new lines'),
    ),
    logBody,
  );
  root.replaceChildren(
    header,
    h(
      'main',
      { class: 'page page-panel' },
      h('div', { class: 'panel-grid' }, serviceCard, profileCard, analysesCard, logCard),
    ),
  );

  const renderState = () => {
    const paused = status.state === 'paused';
    light.className = `light ${!reachable ? 'down' : paused ? 'warn' : 'ok'}`;
    stateText.textContent = !reachable ? 'Not reachable' : paused ? 'Paused' : 'Running';
    toggle.className = `button ${paused ? 'primary' : ''}`;
    toggle.textContent = paused ? 'Start' : 'Pause';
    toggle.disabled = !reachable;
    toggle.title = paused
      ? 'Take analyses again and start those waiting'
      : 'Refuse new analyses and start none of those waiting; running ones go on';
  };

  toggle.addEventListener('click', () => {
    toggle.disabled = true;
    void call('POST', status.state === 'paused' ? '/service/resume' : '/service/pause')
      .then(refresh)
      .catch((error: Error) => toast(error.message, 'error'))
      .finally(renderState);
  });

  const row = (label: string, value: Child) =>
    h('div', { class: 'panel-kv-row' }, h('dt', null, label), h('dd', null, value));

  const copy = (text: string) =>
    h(
      'button',
      {
        type: 'button',
        class: 'button small quiet',
        title: 'Copy to the clipboard',
        onclick: () =>
          void navigator.clipboard
            .writeText(text)
            .then(() => toast('Copied'))
            .catch(() => toast('The browser did not allow copying', 'error')),
      },
      'Copy',
    );

  const renderService = () => {
    const counts = Object.entries(status.analyses).filter(([, n]) => n);
    replace(
      serviceCard,
      h('h2', null, 'Service'),
      h(
        'dl',
        { class: 'panel-kv' },
        row(
          'API',
          h('span', { class: 'inline-field' }, h('code', null, status.url), copy(status.url)),
        ),
        row('Version', `TraceMetis ${status.version} · API v${status.api}`),
        row('Started', [
          stamp(status.startedAt),
          h('span', { class: 'muted' }, ` · up ${uptime(status.startedAt)}`),
        ]),
        status.pausedAt ? row('Paused', stamp(status.pausedAt)) : null,
        row(
          'Listens on',
          status.host === '127.0.0.1' || status.host === 'localhost' || status.host === '::1'
            ? `${status.host}:${status.port} · this computer only`
            : `${status.host}:${status.port} · reachable from the network`,
        ),
        row('Analyses', [
          counts.length
            ? counts.map(([state, n]) =>
                h(
                  'span',
                  { class: `badge state-${state}` },
                  `${n} ${STATE_LABELS[state] ?? state}`,
                ),
              )
            : h('span', { class: 'muted' }, 'None yet'),
        ]),
        row(
          'At once',
          `${plural(status.concurrency, 'complete analysis', 'complete analyses')}; set concurrency.analyses in ${status.configPath}`,
        ),
        row('Uploads', `Up to ${bytes(status.maxUploadBytes)} per log`),
        row('Files', h('code', null, status.workDirectory)),
      ),
    );
  };

  const optionSelect = (
    list: readonly ConfigOption[],
    value: string | undefined,
    empty: string,
    label: string,
  ) =>
    h(
      'select',
      { 'aria-label': label },
      h('option', { value: '' }, empty),
      list.map((o) => h('option', { value: o.id, selected: o.id === value }, o.label)),
    );

  const settingInputs = (setting: AgentSetting | undefined, where: string, empty: string) => {
    const o = options!;
    const client = optionSelect(o.agents, setting?.client, empty, `${where} agent`);
    const provider = optionSelect(
      o.providers.map((p) => ({ id: p, label: p })),
      setting?.provider,
      'The agent’s own login',
      `${where} provider`,
    );
    const model = h('input', {
      type: 'text',
      value: setting?.model ?? '',
      placeholder: 'The agent’s default',
      spellcheck: 'false',
      autocomplete: 'off',
      'aria-label': `${where} model`,
    });
    const effort = optionSelect(o.efforts, setting?.effort, 'Default effort', `${where} effort`);
    return {
      elements: [client, provider, model, effort],
      value: (): AgentSetting => ({
        ...(client.value ? { client: client.value } : {}),
        ...(provider.value ? { provider: provider.value } : {}),
        ...(model.value.trim() ? { model: model.value.trim() } : {}),
        ...(effort.value ? { effort: effort.value } : {}),
      }),
    };
  };

  /** Adds a profile, or edits `profile`. */
  const editProfile = (profile?: AnalysisProfile) => {
    if (!options) return;
    const o = options;
    const name = h('input', {
      type: 'text',
      value: profile?.name ?? '',
      placeholder: 'fast-claude',
      spellcheck: 'false',
      autocomplete: 'off',
      'aria-label': 'Profile name',
    });
    const description = h('input', {
      type: 'text',
      value: profile?.description ?? '',
      placeholder: 'What this profile is for',
      'aria-label': 'Description',
    });
    const agent = settingInputs(profile?.agent, 'Default', 'Saved settings');
    const language = optionSelect(
      o.languages,
      profile?.language,
      'As the request asks, else saved',
      'Language',
    );
    const details = optionSelect(
      [
        { id: 'none', label: 'Only when asked' },
        { id: 'all', label: 'Every block' },
      ],
      profile?.details,
      'As the request asks, else saved',
      'Detail cards',
    );
    const stages = STAGE_ORDER.map((stage) => ({
      stage,
      inputs: settingInputs(profile?.stages?.[stage], stage, 'Same as above'),
    }));
    const stageLabel = (stage: AnalysisStage) =>
      o.stages.find((s) => s.id === stage)?.label ?? stage;
    const problem = h('p', { class: 'warn', hidden: true });
    const save = h(
      'button',
      { class: 'button primary', type: 'button' },
      profile ? 'Save' : 'Add profile',
    );
    const field = (label: string, control: Child, help?: string) =>
      h(
        'div',
        { class: 'field' },
        h('label', null, label),
        h('div', { class: 'control' }, control, help && h('div', { class: 'muted small' }, help)),
      );
    const dialog = modal(
      h(
        'div',
        { class: 'profile-form' },
        field('Name', name, 'Letters, digits, - and _; clients choose the profile by this name.'),
        field('Description', description),
        field(
          'Agent and model',
          h('div', { class: 'profile-agent' }, agent.elements),
          'Empty fields use the settings saved on this computer. A model without a provider runs on the agent’s own login.',
        ),
        h(
          'details',
          {
            class: 'profile-stages',
            open: !!profile?.stages && Object.keys(profile.stages).length > 0,
          },
          h('summary', null, 'Customize by stage'),
          h(
            'div',
            { class: 'stage-grid' },
            stages.map(({ stage, inputs }) => [h('b', null, stageLabel(stage)), inputs.elements]),
          ),
        ),
        field('Language', language),
        field('Detail cards', details),
        problem,
        h(
          'div',
          { class: 'modal-actions' },
          h(
            'button',
            { class: 'button quiet', type: 'button', onclick: () => dialog.close() },
            'Cancel',
          ),
          save,
        ),
      ),
      { title: profile ? `Edit profile ${profile.name}` : 'New analysis profile', wide: true },
    );
    save.addEventListener('click', () => {
      const body: AnalysisProfile = {
        name: name.value.trim(),
        ...(description.value.trim() ? { description: description.value.trim() } : {}),
        agent: agent.value(),
        stages: Object.fromEntries(
          stages.flatMap(({ stage, inputs }) => {
            const value = inputs.value();
            return Object.keys(value).length ? [[stage, value]] : [];
          }),
        ),
        ...(language.value ? { language: language.value as 'en' | 'zh' } : {}),
        ...(details.value ? { details: details.value as 'all' | 'none' } : {}),
      };
      save.disabled = true;
      void call<ProfileList>(
        'PUT',
        `/profiles/${encodeURIComponent(profile?.name ?? body.name)}`,
        body,
      )
        .then((list) => {
          profiles = list;
          renderProfiles();
          dialog.close();
          toast(`Saved profile ${body.name}`);
        })
        .catch((error: Error) => {
          problem.textContent = error.message;
          problem.hidden = false;
        })
        .finally(() => (save.disabled = false));
    });
    name.focus();
  };

  const confirm = (title: string, message: string, action: string, run: () => void) => {
    const ask = modal(
      h(
        'div',
        { class: 'confirm' },
        h('p', null, message),
        h(
          'div',
          { class: 'modal-actions' },
          h('button', { class: 'button quiet', onclick: () => ask.close() }, 'Cancel'),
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
  };

  const profileAction = (method: string, path: string, done: string) =>
    void call<ProfileList>(method, path)
      .then((list) => {
        profiles = list;
        renderProfiles();
        toast(done);
      })
      .catch((error: Error) => toast(error.message, 'error'));

  const renderProfiles = () => {
    const list = profiles;
    replace(
      profileCard,
      h(
        'div',
        { class: 'panel-card-head' },
        h('h2', null, 'Analysis profiles'),
        h('span', { class: 'grow' }),
        h(
          'button',
          {
            class: 'button small primary',
            type: 'button',
            disabled: !options,
            onclick: () => editProfile(),
          },
          'New profile',
        ),
      ),
      h(
        'p',
        { class: 'muted' },
        'A profile names the agents and models an analysis runs on. Clients choose one by name; an upload that names none uses the default.',
      ),
      !list
        ? h('p', { class: 'muted' }, 'Loading…')
        : h(
            'table',
            { class: 'panel-table' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Name', 'Agent and model', 'Output', 'Description', ''].map((t) =>
                  h('th', null, t),
                ),
              ),
            ),
            h(
              'tbody',
              null,
              list.profiles.map((p) =>
                h(
                  'tr',
                  null,
                  h(
                    'td',
                    null,
                    h('b', null, p.name),
                    p.name === list.default && h('span', { class: 'chip' }, 'default'),
                  ),
                  h(
                    'td',
                    null,
                    settingText(p.agent),
                    p.stages && Object.keys(p.stages).length > 0
                      ? h(
                          'div',
                          { class: 'muted small' },
                          Object.entries(p.stages)
                            .map(([stage, s]) => `${stage}: ${settingText(s)}`)
                            .join(' · '),
                        )
                      : null,
                  ),
                  h(
                    'td',
                    { class: 'muted' },
                    [
                      p.language === 'zh' ? '中文' : p.language === 'en' ? 'English' : '',
                      p.details === 'all'
                        ? 'every card'
                        : p.details === 'none'
                          ? 'cards when asked'
                          : '',
                    ]
                      .filter(Boolean)
                      .join(', ') || '—',
                  ),
                  h('td', { class: 'muted' }, p.description ?? ''),
                  h(
                    'td',
                    { class: 'panel-actions' },
                    h(
                      'button',
                      {
                        class: 'button small',
                        type: 'button',
                        disabled: !options,
                        onclick: () => editProfile(p),
                      },
                      'Edit',
                    ),
                    p.name !== list.default &&
                      h(
                        'button',
                        {
                          class: 'button small quiet',
                          type: 'button',
                          title: 'Uploads that name no profile use this one',
                          onclick: () =>
                            profileAction(
                              'POST',
                              `/profiles/${encodeURIComponent(p.name)}/default`,
                              `${p.name} is the default`,
                            ),
                        },
                        'Make default',
                      ),
                    list.profiles.length > 1 &&
                      h(
                        'button',
                        {
                          class: 'button small quiet',
                          type: 'button',
                          onclick: () =>
                            confirm(
                              'Delete this profile?',
                              `Clients that name ${p.name} can no longer start analyses with it. Analyses it started stay.`,
                              'Delete profile',
                              () =>
                                profileAction(
                                  'DELETE',
                                  `/profiles/${encodeURIComponent(p.name)}`,
                                  `Deleted ${p.name}`,
                                ),
                            ),
                        },
                        'Delete',
                      ),
                  ),
                ),
              ),
            ),
          ),
    );
  };

  const showLog = (a: ServiceAnalysis) => {
    const body = h('pre', { class: 'panel-log analysis-log' }, 'Loading…');
    modal(body, { title: `Log of ${a.title ?? a.id}`, wide: true });
    void call<{ lines: string[] }>('GET', `/analyses/${encodeURIComponent(a.id)}/log`)
      .then((log) => (body.textContent = log.lines.join('\n') || 'Nothing logged yet.'))
      .catch((error: Error) => (body.textContent = error.message));
  };

  const analysisAction = (a: ServiceAnalysis, method: string, path: string, done: string) =>
    void call(method, `/analyses/${encodeURIComponent(a.id)}${path}`)
      .then(() => {
        toast(done);
        return refresh();
      })
      .catch((error: Error) => toast(error.message, 'error'));

  const renderAnalyses = () => {
    replace(
      analysesCard,
      h(
        'div',
        { class: 'panel-card-head' },
        h('h2', null, 'Analyses'),
        h('span', { class: 'grow' }),
        h('span', { class: 'muted small' }, plural(analyses.length, 'analysis', 'analyses')),
      ),
      !analyses.length
        ? h(
            'p',
            { class: 'muted' },
            `None yet. Upload a session log with POST ${SERVICE_API_PATH}/analyses?format=<format>&profile=<name>, or start one from the web app with this service chosen in its Settings.`,
          )
        : h(
            'table',
            { class: 'panel-table' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Session', 'Profile', 'State', 'Progress', 'Started', ''].map((t) =>
                  h('th', null, t),
                ),
              ),
            ),
            h(
              'tbody',
              null,
              analyses.slice(0, 200).map((a) => {
                const running =
                  a.state === 'running' || a.state === 'queued' || a.state === 'watching';
                return h(
                  'tr',
                  null,
                  h(
                    'td',
                    { class: 'panel-title' },
                    h('b', { title: a.title ?? '' }, a.title ?? a.id),
                    h(
                      'div',
                      { class: 'muted small mono' },
                      a.id,
                      a.sourceBytes ? ` · ${bytes(a.sourceBytes)}` : '',
                    ),
                  ),
                  h('td', null, a.profile ?? '—'),
                  h(
                    'td',
                    null,
                    h(
                      'span',
                      { class: `badge state-${a.state}`, title: a.error ?? '' },
                      running && h('span', { class: 'pulse' }),
                      STATE_LABELS[a.state] ?? a.state,
                    ),
                    a.error && h('div', { class: 'warn small panel-error' }, a.error),
                  ),
                  h(
                    'td',
                    { class: 'muted' },
                    `${plural(a.goals, 'goal')} · ${a.analyzedActions}/${Math.max(a.observedActions, a.analyzedActions)} actions`,
                    a.details && a.state === 'running'
                      ? h(
                          'div',
                          { class: 'small' },
                          `${a.details.done}/${a.details.total} detail cards`,
                        )
                      : null,
                  ),
                  h('td', { class: 'muted', title: stamp(a.createdAt) }, relative(a.createdAt)),
                  h(
                    'td',
                    { class: 'panel-actions' },
                    h(
                      'button',
                      { class: 'button small quiet', type: 'button', onclick: () => showLog(a) },
                      'Log',
                    ),
                    a.state === 'complete' &&
                      h(
                        'a',
                        {
                          class: 'button small quiet',
                          href: `${SERVICE_API_PATH}/analyses/${encodeURIComponent(a.id)}/export`,
                          title: 'Download the page with the tree and its timeline',
                        },
                        'Page',
                      ),
                    running
                      ? h(
                          'button',
                          {
                            class: 'button small',
                            type: 'button',
                            onclick: () => analysisAction(a, 'POST', '/cancel', 'Stopping it'),
                          },
                          'Stop',
                        )
                      : a.state !== 'complete' &&
                          h(
                            'button',
                            {
                              class: 'button small',
                              type: 'button',
                              onclick: () => analysisAction(a, 'POST', '/resume', 'Resuming it'),
                            },
                            'Resume',
                          ),
                    !running &&
                      h(
                        'button',
                        {
                          class: 'button small quiet',
                          type: 'button',
                          onclick: () =>
                            confirm(
                              'Delete this analysis?',
                              'Its files and the uploaded log are removed from this service. Copies its client made stay there.',
                              'Delete',
                              () => analysisAction(a, 'DELETE', '', 'Deleted'),
                            ),
                        },
                        'Delete',
                      ),
                  ),
                );
              }),
            ),
          ),
    );
  };

  const renderLines = (added: readonly ServiceLogLine[]) => {
    const atEnd = logBody.scrollTop + logBody.clientHeight >= logBody.scrollHeight - 8;
    for (const line of added)
      logBody.appendChild(
        h(
          'div',
          { class: `log-line ${line.level}` },
          h('span', { class: 'log-time' }, new Date(line.at).toLocaleTimeString()),
          h('span', { class: 'log-level' }, line.level),
          h('span', { class: 'log-text' }, line.text),
        ),
      );
    while (logBody.childElementCount > LOG_LINES) logBody.firstElementChild?.remove();
    if (follow.checked && (atEnd || added.length === lines.length))
      logBody.scrollTop = logBody.scrollHeight;
  };

  async function refresh() {
    try {
      const [s, list, logs] = await Promise.all([
        call<ServiceStatus>('GET', '/service'),
        call<ServiceAnalysis[]>('GET', '/analyses'),
        call<ServiceLogs>('GET', `/service/logs?after=${next}`),
      ]);
      status = s;
      analyses = list;
      next = logs.next;
      lines.push(...logs.lines);
      if (lines.length > LOG_LINES) lines.splice(0, lines.length - LOG_LINES);
      reachable = true;
      renderService();
      renderAnalyses();
      renderLines(logs.lines);
    } catch (error) {
      if ((error as PanelError).status === 401) {
        loginScreen(root, 'The service no longer accepts this page’s access token.');
        clearInterval(timer);
        return;
      }
      reachable = false;
    }
    renderState();
  }

  const loadProfiles = async () => {
    try {
      [profiles, options] = await Promise.all([
        call<ProfileList>('GET', '/profiles'),
        call<ProfileOptions>('GET', '/options'),
      ]);
    } catch (error) {
      toast((error as Error).message, 'error');
    }
    renderProfiles();
  };

  renderState();
  renderService();
  renderProfiles();
  renderAnalyses();
  const timer = setInterval(() => void refresh(), POLL_MS);
  await Promise.all([refresh(), loadProfiles()]);
}

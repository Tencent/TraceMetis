# @tracemetis/web

The local web app, the live goal-tree viewer, the static page exporter and the analysis
service. One browser bundle serves the first three surfaces: the web app at `tracemetis web`,
the temporary viewer that `tracemetis analyze` opens, and the offline page from
`tracemetis export`. The analysis service that `tracemetis serve` runs has its own API and
control panel ([below](#the-analysis-service)).

The package depends only on `core` and `plugin-sdk`. It owns no files: the CLI's
`Workbench` implements the `WebHost` interface (sessions, analyses, configuration) and this
package serves it; the CLI's `AnalysisService` implements `AnalysisServiceHost` in the same
way. That keeps the scan, the analysis runs and `~/.tracemetis` in the CLI.

## Using it

```sh
tracemetis web            # prints the address; Ctrl+C stops the web app
tracemetis web --open     # also opens the browser
```

Below, "the service" is the web app's server unless the text says the analysis service.

| Page     | What it does                                                                                                                                         |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Home     | Scans this computer, adds one session file, shows and edits the folders a scan reads, and lists the analysis engines with their state and providers  |
| Sessions | Lists converted sessions, adds one file, shows the actions a session converts to                                                                     |
| Analyses | Every analysis the service or the command line started, with its state and log; a search and a state filter narrow the list                          |
| Analysis | The tree as it is built (new boxes green, updated blue), progress, the agents and models used, details, actions with raw events, replay, HTML export |

The first visit opens Home, and so do its tab and the TraceMetis name in the header. Sessions
opens Home too while no session has been scanned or added, and Analyses while there is also no
analysis. **Settings**, the gear at the right of the header, opens over the page: what new
analyses propose, each stage's agent, provider, model and effort, the providers and the
budgets in `~/.tracemetis/config.json`. API keys never reach the browser. Every change saves
by itself half a second after the last edit, and the bottom bar says when it is saved; a field
that is not valid is marked and holds the save back. Closing Settings saves what waits, and
asks first only when a change cannot be saved.

Home lists the agents analyses can run on and the providers in the configuration file, each
with a light: green when the agent is logged in or the provider answers, red when not, hollow
when the agent is not installed. Pi and CodeBuddy have no login check. An agent that is not
logged in has a **Log in** link that shows the command to run. Logins are read from
`claude auth status`, `codex login status`, the Cursor Agent SDK's `whoami` and `agy models`,
which call no model; a provider is asked for its model list, which spends no tokens. This happens once when
the service starts, when a provider is saved, and when a light or **Check again** is clicked.
In between, model calls of analyses keep the lights current: a call that answers turns its
light green, and one that cannot reach the provider or is refused its key or login turns it
red. Other failures, such as budgets or invalid output, leave the light as it is, and opening
or refreshing a page never checks anything. The header's status sums the lights up.

A provider shows the mark of the service its address points to, such as OpenRouter or DeepSeek,
else that of the API it speaks: Anthropic, OpenAI or LiteLLM. The last row adds a provider; the pencil on a provider's row edits it and the minus removes it
after a confirmation. Each of these saves only that provider and leaves the other settings as
saved. The stages that use a renamed provider follow it, and those of a removed one go back to
the agent's own login and model. The Providers section of Settings shows the same providers as
tiles.

The button with the half sun and half moon in the header switches the colors from Auto, which
follows the system, to Light and to Dark. The choice is `theme` in the configuration file, so
every open page and the next visit use it; Settings keeps it when saving. Exported pages open
in that theme and have the same button, whose choice the browser keeps for offline pages.

Select one or more sessions and choose **Analyze** (a completed log) or **Watch live**
(a log that is still being written). The start dialog shows the agent, provider, model and
thinking effort of the default and of each stage for confirmation, in the same table as
Settings. It proposes the choices of the last analysis started here,
or the saved settings when **New analyses propose** in Settings says so (`prefill` in the
file). An empty choice keeps what Settings say. The dialog also asks for the language of
the names, conclusions and cards, English or Chinese. It proposes the language of the
session's last analysis, else **Output language** in Settings (`language` in the file),
else English. **Manage providers** opens Settings
over the dialog, and what is saved there appears in it. Live analyses start at once; completed ones run two at a
time. A watched analysis can be finished from its page once the agent has ended, which runs
the final batch and the detail cards.

The dialog's **Detail cards** checkbox says whether every block gets its card (reader
questions and facts, three model calls per block) once the tree is finished. It is unchecked
unless **Detail cards** in Settings says **Write every card** (`details` `all` in the file).
Without cards, the tree shows names and conclusions, and a selected block shows the goals,
requirements and limits the tree records for it. Once the tree is finished and nothing else runs
the analysis, its page offers **Write detail cards** for every block, which also gives later
batches of the analysis their cards, and a selected block without one offers **Write detail
card** for that block alone: only its card is written, and the button spins until the card
replaces it. Cards asked for while others are written are written next. Both run the "Write
details" stage on the finished tree only, without reading the log again. Cards do not depend
on each other, so an analysis writes **Detail card concurrency** of them at once (two unless
Settings say otherwise, `concurrency.details` in the file). **Continue**, **Watch live** and
**Finish** keep the cards an analysis has asked for and write again those whose block changed.

When Settings name an [analysis service](#the-analysis-service), the dialog's **Where to
analyze** section chooses between **This computer** and **Analysis service**, and for the
service one of the profiles it offers. It proposes what **New analyses run on** and
**Profile** in the Settings card say. On the service, the profile chooses the agents and models,
so the agents table and the connectivity test are hidden; the output language and detail cards
still apply. Watch live always runs on this computer.

**Connectivity test**, between Cancel and Start in the dialog, sends each distinct agent and
model the analysis would use a one-word message and shows how each answered, with its time and
tokens. **Availability test** on the home page does the same for the agents and models chosen
in Settings, after listing them and asking for confirmation. Both ask at low effort, except
Antigravity, whose model names carry their effort, and use very few tokens; a call that
answers also marks its agent or provider as working on the home page.

When a run uses up its token budget it stops and keeps what it finished; **Continue** resumes it
with a fresh budget.

Progress counts every action in the session's log, read or not: the service converts the log
again when it grows (every few seconds while an analysis runs, and when the list or an
analysis page is opened), so the total rises as the agent writes. An analysis that has ended
(complete, stopped, failed or cancelled) and is behind its log, or that did not finish, shows
**Continue** with `+N` for the actions it has not analyzed yet, on its page, in Analyses and in
the session's row in Sessions. Continuing reuses the batches and cards that are unchanged.

**Follow** in a session's row (or `tracemetis sessions follow <id>`) saves that the session is
followed: the service checks its log every 10 seconds and continues the latest analysis by
itself when it is complete and the log has new actions, at once when 22 have gathered and
otherwise after the log has been quiet for a minute. A failed or stopped analysis waits for
**Continue**. **Following** turns it off.

An analysis page has the same session buttons in its header: **Follow**, **Re-analyze** and,
while the session was written in the last 10 minutes, **Watch live**. Re-analyze and Watch live
are hidden while an analysis of the session runs. The agents and models of the analysis are one
pill beside its title, such as `Claude · sonnet-4-5 +1`, which opens to the stages each ran.

Watch live on a session that already has a tree keeps it: the analysis shown, or in Sessions
the latest one, goes on as a live analysis from its last committed batch, and **Finish**
completes it again. Only a session without a usable tree starts a new analysis; Re-analyze
always does. On the command line, `tracemetis analyze … --out <dir> --resume --watch` does the
same for a complete analysis.

The agents table in Settings and in the start dialog has a row for the default and one per
stage: an agent, a provider (empty is the agent's own login), a model name and a thinking
effort. Empty fields fall back to the default row, and their labels say to what. A provider
and its model go together, so a row that types only a model runs it on the agent's own login.
A model on an agent's own login is one of that agent's models: a row that picks another agent
does not take it from the row or settings it falls back to, and runs the other agent's
default model, in the table as in the analysis. Choosing another agent on the agent's own
login empties the model of that row, and of the rows that follow its agent, and asks the new
agent for its models; choosing another provider, or the agent's own login, empties the model
and asks the new provider or login. Each provider and login is asked once until it is edited.
The ✕ in the model field empties it. The model
field's list ends with **Discover models**, which asks again and reads "Discovering…" while it
does; the list then holds the models found, filtered as you type, and still takes any typed
name, and every row on that provider offers the same list.

Adding, editing or removing a provider in Settings saves it on its own, from the provider's
dialog. **Restore defaults** asks first, then clears the agents table, the language and
detail-card defaults and the budgets, and keeps providers and session sources.

Sessions are grouped by the working directory the agent ran in, the directory with the
latest session first. A directory folds from its header, whose checkbox selects its sessions;
**Collapse all** and **Expand all** act on every listed directory, and the folding is kept in
the browser. A search shows its matches in folded directories too. Analyses shows one block
per session with its analyses inside, newest first.

Clicking a converted session's row, or Enter on its title, opens the actions its log converts
to, the units an analysis groups into goals, without starting one. Each user message starts a
turn; the assistant's text and the tool calls follow, a tool action shows the tool, how many
calls it groups and their inputs, and failed calls are marked. The popup searches the actions,
filters them by kind or to failed calls, and opens an action to the events it was made of
(`GET /api/sessions/<id>/actions` and `/actions/<n>`). A log that has grown is converted again
first, so the session's counts in the list follow.

A session analyzed before shows **View** (its latest analysis), **Continue** when that
analysis can go on, and **Re-analyze**, which starts another analysis from the beginning after
a warning; earlier ones are kept. A session with an
analysis running or queued links to it instead and cannot be started again, by the page or the
API. When a session has several analyses, **N runs** lists them (`#/analyses/<session>`),
each row is marked with its number ("Run 2"), and an analysis page links to the other runs.

**Delete**, in Analyses and on an analysis page, removes an analysis that nothing runs after a
confirmation (`DELETE /api/analyses/<id>`; a running one is stopped first). An analysis the
service started lives in the work directory, and deleting it removes its tree, detail cards,
exported page and log; the session log it read is never touched. One a command wrote with
`--out` elsewhere only leaves the list and keeps its files. Other open pages of a deleted
analysis go back to the list.

### Consent and scanning

Nothing is read before **Scan this computer** on Home, which gives the consent and scans. Home
names the exact directories a scan reads, all of them under **View scan scope** and each
agent's on its tile (Claude Code `~/.claude/projects`, Codex `~/.codex/sessions` and
`~/.codex/archived_sessions`, following `CLAUDE_CONFIG_DIR` and `CODEX_HOME`, Cursor
`~/.cursor/projects`, WorkBuddy `~/.workbuddy/projects`, following `WORKBUDDY_CONFIG_DIR`, and
Antigravity `~/.gemini/antigravity/brain`, `~/.gemini/antigravity-cli/brain` and
`~/.gemini/antigravity-ide/brain`, and Pi `~/.pi/agent/sessions`, following
`PI_CODING_AGENT_DIR` and `PI_CODING_AGENT_SESSION_DIR`),
where results are stored, and that scanning makes no model calls and uploads nothing. Once
the scan has found sessions, the Sessions page opens and shows their conversion. Beside the logs, a scan
reads the names Codex, the Cursor app and Antigravity keep for those sessions: Codex's
`session_index.jsonl` in its home, and, read-only, the `cursorDiskKV` table of
`User/globalStorage/state.vscdb` in the data directory of each Cursor app instance (`Cursor`,
and others such as `Cursor-Second`) under the home that holds `.cursor/projects`, and the
`conversation_summaries.db` beside each Antigravity `brain` folder, which also names the
conversation's workspace and the conversation that started it. The decision is
saved in `sessions/consent.json`; a single file can be imported without granting it.

The folders a scan reads for an agent can be changed. Clicking the agent's tile on Home, or
the pencil beside it under **Agents to scan** in Settings, opens its session source: each folder
can be edited, removed or added, with the same folder suggestions as a typed path, and
**Restore default** puts back the agent's own folders. A folder is absolute or starts with `~`.
**Save** writes the list to `scan.sources` in the configuration file (`tracemetis config
scan.sources.<agent> <folders>`, separated as in `PATH`); a list that is the agent's own is not
written, so it keeps following the agent's home. The tile then says **Custom folders** and the
pencil turns to the accent color. Sessions already listed stay when the folders change; the
next scan reads the new ones.

**Add session manually** on Home, **Import a single file** and **Add session** on Sessions
take one log without scanning, by its path on this computer (`~` stands for the home folder).
The file is converted where it is, so the list follows it as it grows. While a path is typed,
a list under the field offers the folders and `.jsonl` logs it can continue with
(`GET /api/sessions/complete?path=…`): folders first, then logs newest first, hidden entries
included, at most 100 at a time. Arrow keys move through the list, Tab or Enter takes
an entry, Escape closes the list and Ctrl+Space opens it again.

Each session is converted with the same code as `tracemetis trajectory` and indexed in
`sessions/index.json`. A rescan reconverts only sessions whose size changed. Sessions
TraceMetis itself started (its labelers under `<work>/agents`) are skipped. A session is
titled by the name its agent keeps (a `/rename` or generated title in Claude Code and
WorkBuddy logs, a Codex thread name, a Cursor chat name, an Antigravity conversation title, a Pi session name),
else by its first request. The Cursor
app stores chat names on the computer it runs on, so the chats of a remote workspace keep their
first request as the title.

## The analysis service

`tracemetis serve` runs TraceMetis as a service: programs, and the web apps and commands of
other computers, send it session logs, and it analyzes them on the agent logins and providers of
the computer it runs on. Analyses run as in the web app, two complete ones at a time unless
`concurrency.analyses` says otherwise, and are kept in `<work>/analysis-service/`.

```sh
tracemetis serve                  # API at http://127.0.0.1:8766/api/v1/tracemetis, panel at /
tracemetis serve --open           # also opens the control panel
tracemetis serve --paused         # starts paused
tracemetis serve --host 0.0.0.0   # listens on the network, not only on this computer
```

It prints the API's address, its access token and the control panel's address. Ctrl+C stops
it; analyses that run stop with it and continue with Resume. `--max-upload-mb` (512 by
default) limits the size of a log once decompressed, `--rotate-token` replaces the token and
`--work-dir` chooses the work directory.

### Profiles

A profile is a named way to analyze: a default agent, provider, model and thinking effort,
other choices for some of the stages (`label`, `organize`, `name`, `present`), and the language
and detail cards an analysis writes unless its request says otherwise. Empty fields fall back
to the saved settings of the service's computer, as in the agents table of Settings. A profile
is checked as the start dialog's choices are, when it is saved and again when an analysis
starts with it: an unknown agent or effort, or a provider the service's settings do not define,
is refused. The profiles are kept in `<work>/analysis-service/profiles.json`; until one is
saved, the service offers `default`, which uses the saved settings. An analysis that names no
profile uses the default one.

### The API

Every request sends `Authorization: Bearer <token>`. Answers are JSON (`shared/service.ts`
holds their types); errors are `{ "error": { "message": … } }` with a 4xx or 5xx status.

| Request                                                     | What it does                                                                                          |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `GET /api/v1/tracemetis`                                    | Identifies the service: API version, TraceMetis version, state, default profile, accepted log formats |
| `GET /service`                                              | State, address, work directory, analyses by state, concurrency and upload limit                       |
| `POST /service/pause`, `/service/resume`                    | Pauses or starts the service                                                                          |
| `GET /service/logs?after=N`                                 | Service log lines after line `N`, and the number to ask with next                                     |
| `GET /profiles`, `GET /profiles/<name>`                     | The profiles and the default one, or one profile                                                      |
| `PUT /profiles/<name>`                                      | Adds or replaces a profile; a different `name` in the body renames it                                 |
| `DELETE /profiles/<name>`                                   | Removes a profile, but not the last; removing the default makes the first one left the default        |
| `POST /profiles/<name>/default`                             | Makes it the default                                                                                  |
| `GET /options`                                              | Agents, efforts, stages, languages and saved providers, for profile editors                           |
| `POST /analyses?format=&profile=&title=&language=&details=` | Body: the session log, plain or with `Content-Encoding: gzip`. Starts or queues its analysis (202)    |
| `GET /analyses`, `GET /analyses/<id>`                       | Analyses with their state, progress and profile                                                       |
| `GET /analyses/<id>/result`                                 | The latest committed tree with box titles and the detail cards written                                |
| `GET /analyses/<id>/log?after=N`                            | The analysis's own log after line `N`                                                                 |
| `GET /analyses/<id>/files`, `/files/<path>`                 | The analysis directory's files, and one file's bytes                                                  |
| `GET /analyses/<id>/export`                                 | The offline HTML page                                                                                 |
| `POST /analyses/<id>/cancel`, `/resume`                     | Stops it, or continues it from its last committed batch                                               |
| `POST /analyses/<id>/details`                               | `{ "targets": "all" }` or a list of goal IDs: writes detail cards                                     |
| `PUT /analyses/<id>/source`                                 | Replaces the log of an analysis that does not run, so Resume continues with what was added            |
| `DELETE /analyses/<id>`                                     | Stops and removes it with its uploaded log                                                            |

Paths after the first row are relative to `/api/v1/tracemetis`. `format` is detected from the
log when omitted. A paused service refuses new analyses (503) and starts none of those waiting;
those running go on. For example:

```sh
TOKEN=$(cat ~/.tracemetis/analysis-service/token)
API=http://127.0.0.1:8766/api/v1/tracemetis
curl -H "Authorization: Bearer $TOKEN" "$API/profiles"
curl -H "Authorization: Bearer $TOKEN" --data-binary @session.jsonl \
  "$API/analyses?profile=default&language=en"          # answers the analysis with its "id"
curl -H "Authorization: Bearer $TOKEN" "$API/analyses/<id>"
curl -H "Authorization: Bearer $TOKEN" "$API/analyses/<id>/result"
```

The service analyzes complete logs. A live log is watched on the computer that writes it.

### The control panel

The address `tracemetis serve` prints opens the control panel, which stores the token in a
cookie (a page without it asks for the token). Its header shows whether the service runs, and
**Pause** and **Start** switch it. Its cards show:

- **Service**: API address, version, uptime, whether it listens beyond this computer, analyses
  by state, how many run at once, upload limit and work directory.
- **Analysis profiles**: each profile's agents and models. **New** and **Edit** open a form for
  the name, description, default agent, provider, model and effort, the choices of each stage,
  the language and the detail cards; **Make default** and **Delete** act on one profile.
- **Analyses**: state, profile and progress of each analysis, its log, its page to download,
  and **Stop**, **Resume** and **Delete**.
- **Service log**: starts, pauses, uploads, finished and failed analyses and refused requests,
  following new lines while **Follow** is checked. It is also written to
  `<work>/analysis-service/service.log`.

The panel refreshes every two seconds.

### Analyzing on the service from the web app and the command line

The **Analysis service** card in Settings takes the service's address and access token, tells
whether it answers, links to its control panel, and lists its profiles to choose the one new
analyses propose. **New analyses run on** makes the service the default of the start dialog.
**Use the service of this computer** fills in the address of a `tracemetis serve` running on the
same computer and work directory; its token is then found by itself
(`<work>/analysis-service/service.json`). The same settings are `service.url`, `service.token`
(or `service.tokenEnv`), `service.profile` and `service.default` in `~/.tracemetis/config.json`:

```sh
tracemetis config service.url http://build-box:8766/api/v1/tracemetis
printf '%s' "$TOKEN" | tracemetis config set --stdin service.token
tracemetis config service.default true
tracemetis service status                 # state and analyses of the service
tracemetis service profiles               # its profiles
tracemetis service profiles set fast --agent codex --model gpt-5.5 --effort low
tracemetis config service.profile fast
tracemetis analyze codex rollout.jsonl --out /tmp/run --service --profile fast
```

An analysis started on the service is listed and shown like any other: the web app uploads the
log, then copies the analysis directory from the service as it grows, so its page, progress,
replay, detail cards and export work unchanged, and its log follows the service's. Stop,
Continue, Write detail cards and Delete act on the service; Continue uploads the log again when
it has grown. `analysis.service.json` in the directory records the service, profile and remote
ID, so `tracemetis analyze … --resume` and a restarted web app follow the same analysis again.
`--no-service` runs one analysis here although `service.default` is set. A log uploaded from
Cursor loses the place of its workspace, which the service cannot read.

### Security of the analysis service

- It listens on `127.0.0.1` unless `--host` names another address, and on loopback rejects
  requests whose `Host` is not its own address (421).
- Every API request needs the token in `<work>/analysis-service/token` (mode 0600), compared in
  constant time; the panel's `?token=` address exchanges it for an `HttpOnly`,
  `SameSite=Strict` cookie. Requests that change state from a browser must come from its own
  origin (403).
- Uploaded logs leave the computer that sends them. On another address than loopback the token
  and the logs travel unencrypted, so use it only on a trusted network or behind a TLS proxy.
- A file request is limited to the analysis directory; paths with `..`, separators or links
  that lead outside are refused.

## The viewer

### Layout

Goals are nested boxes. Siblings in a sequence run left to right with arrows; the children
of an iteration or a decomposition stack inside their parent. Side goals that do not belong
to the main line sit in a separate band, and constraints are chips on the goal they bind.
Each box shows its status icon, short title, result, kind badges (`attempt`, `iteration`),
issue counts and the number of attributed actions.

### Folding

The canvas has a block budget derived from its size (24 to 150 blocks). In **Auto** mode the
viewer spends it best-first: subtrees open in order of a score that favours many actions,
many descendants, trouble (failed goals or issues), active goals and recent changes, and
penalises depth. The ancestors of the selected goal, of goals that just changed and of search
matches open even past the budget, so a change does not happen inside a folded box unless
you folded it yourself.

- A folded box shows `N sub-goals` (all its descendants) and one coloured status dot per
  child (up to 14, then a marker for the rest), so a failed child stays visible.
- Only judged outcomes get a status mark. The labeling marks failures only, so in-progress
  goals, goals of a finished run (`unknown`, shown as "Ended") and unjudged constraints stay
  plain.
- A sibling list longer than eight keeps its first two and last three members plus any that
  matter now (troubled, active, changed, selected), and collapses each gap into a stub.
- **Collapse all** shows only the top blocks, `1`, `2` and `3` unfold that many levels below
  the top, **Expand all** unfolds everything including long lists, and **Auto** returns to the
  budget (keys `0`–`3`, `e` and `a`). The chevron on a box overrides any mode until the
  mode changes. The focus button on a hovered or selected box (or a double-click) shows only that
  subtree; the back button by the breadcrumb (`Esc`) and the breadcrumb lead back out.
- `Find a block` (`/`) searches goal titles and results and constraint text, and opens the
  paths to the matches.
- Dragging the canvas, or the empty inside of a box, pans the tree; text, buttons and box
  headers keep their clicks.

### Change effects

Each committed batch is diffed against the frame on screen by goal ID.

| Change                          | Effect                                                           |
| ------------------------------- | ---------------------------------------------------------------- |
| New goal or constraint          | Rises in with a green outline that stays until the next batch    |
| Status, title or result changed | Blue outline that stays, the changed text flashes, a badge shows |
| Moved to another parent         | Slides from its old position to the new one                      |
| Removed                         | A red ghost fades out where it was; the parent counts removals   |
| Only new actions attributed     | The action counter ticks                                         |

Effects play when a live batch arrives and when stepping through the timeline. The outlines and
the counts on folded blocks fade once replay reaches the last batch or the analysis stops, so a
finished tree reads plain. With
`prefers-reduced-motion`, boxes appear without motion. The batch in flight is shown as a
hatched segment on the timeline and an "Analyzing actions N–M…" indicator on the canvas.

### Timeline replay

Every committed batch is one frame (tree snapshot, box labels, action range, commit time).
The timeline steps, scrubs and plays through frames at 0.5× to 8×; the keyboard uses `←`,
`→`, `Home`, `End` and space (`/` searches, `f` focuses the selected goal, `d` and `t` show
or hide the details and the timeline). Collapsing the timeline folds it into a bottom drawer
strip that pulls up or clicks open in place; the seam beside the details drags wider or
narrower and double-clicks back to its default width, and the layout is kept in the browser. A live analysis
follows new batches until you move away from the last frame; **Live** returns to it. Selecting
a goal marks its actions on the timeline.

## Static export

`renderExport`, `renderStaticPage` and the `tracemetis.web-export` exporter plugin write one
HTML file with the same viewer and every frame embedded. The page loads nothing from the
network; its CSP is `default-src 'none'` plus inline script, inline style and `data:` images.
Frames are stored as deltas
(`encodeFrames` / `decodeFrames`): each frame carries only the goals, constraints and labels
that differ from the previous one, so replay data stays close to the size of one tree. The page
records when it was generated; otherwise the same analysis and theme render the same bytes. The page opens in the `theme` of the
configuration file (`renderStaticPage({ theme })`, or the exporter's `theme` option), and its
header button switches it for the reader, who keeps the choice in the browser.

```ts
import { renderExport } from '@tracemetis/web';

const html = await renderExport({ sessions: [view] }); // view: SessionView with timeline
```

## Security

The service is for one person on one computer.

- It binds to `127.0.0.1` and rejects requests whose `Host` is not its own address (421),
  which defeats DNS rebinding.
- Every API request needs the random token printed at start. `?token=` is exchanged once
  for an `HttpOnly`, `SameSite=Strict` cookie named after the port; `Authorization: Bearer`
  works for scripts. The token is kept in `<work>/web-token` (mode 0600, as is `service.json`),
  so the printed address and open pages keep working when the service restarts;
  `tracemetis web --rotate-token` replaces it. A page whose token the service turns down
  (401) says its access expired and asks to open the address from the terminal again, and
  reconnects once that address is open in the browser; a service that does not answer is
  shown as disconnected and retried.
- Requests that change state must come from the app's own origin (403).
- Pages are served with a strict CSP, `X-Frame-Options: DENY` and no referrer.
- The configuration API returns API keys as "stored (…last four)" or the name of an
  environment variable and whether it is set; saving keeps a stored key unless it is replaced.

## Development

```sh
npm run build                                # tsc -b, then bundles the browser app
node plugins/web/scripts/bundle.mjs          # the browser bundle only
TRACEMETIS_DEBUG_BUNDLE=1 node plugins/web/scripts/bundle.mjs  # unminified
```

`src/app/**` runs in the browser and is checked by `tsconfig.app.json`; it must not import
Node modules (the bundle fails if it does). `src/shared/**` is used on both sides.
`src/server/**` and `src/export.ts` run in Node. `src/app/streams-worker.ts` is bundled on its
own as `dist/browser/streams.js`, a shared worker that holds one connection per event stream
for all pages of the service in a browser: a browser opens at most six connections to the
service, and streams held by each page would leave the pages' requests waiting. `app.js` names
the worker with its digest, so pages of a new build start their own; where shared workers are
missing, each page opens its streams itself. Installs and sign-ins answer at once and report
how they end in `health` events, so they hold no connection either. Tests: `tests/web.test.ts` (codec, page,
server rules) and the service flows in `tests/analysis.test.ts` and `tests/workbench.test.ts`.

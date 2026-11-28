# Plugins

| Package                       | Role                                                                                         |
| ----------------------------- | -------------------------------------------------------------------------------------------- |
| `@tracemetis/trajectory`      | Claude Code, Codex, Cursor, WorkBuddy, Antigravity and Pi sources, action grouping and facts |
| `@tracemetis/local-store`     | Content-addressed artifacts and atomically committed checkpoints                             |
| `@tracemetis/model-anyagent`  | The model provider of every analysis stage, over AnyAgent sessions                           |
| `@tracemetis/anyagent`        | Text-only agent sessions on Claude, Codex, Pi, Cursor, CodeBuddy and Antigravity             |
| `@tracemetis/model-cli`       | One `claude -p` or `codex exec` process per call, for `analyze-goals --engine cli`           |
| `@tracemetis/presentation`    | Display text and three-turn detail cards ([guide](presentation/README.md))                   |
| `@tracemetis/web`             | Local web app, live viewer and offline page exporter ([guide](web/README.md))                |
| `@tracemetis/plugin-template` | Compile-checked starter for a new plugin ([authoring guide](../docs/plugins.md))             |

## Read a trajectory

After `npm ci` and `npm run build`, run this example from the repository root with a
format (`claude-code`, `codex`, `cursor`, `workbuddy` or `antigravity`) and a JSONL path.

```sh
node --input-type=module - claude-code ~/.claude/projects/<project>/<session>.jsonl <<'JS'
import {
  claudeCodeSource,
  codexSource,
  cursorSource,
  workbuddySource,
  antigravitySource,
  groupActions,
} from '@tracemetis/trajectory';

const [format, file] = process.argv.slice(2);
const sources = {
  'claude-code': claudeCodeSource,
  codex: codexSource,
  cursor: cursorSource,
  workbuddy: workbuddySource,
  antigravity: antigravitySource,
};
const source = sources[format];
if (!source) throw new Error('Expected ' + Object.keys(sources).join(', '));
const context = {
  runId: 'local',
  signal: new AbortController().signal,
  budget: { maxModelCalls: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRepairRounds: 0 },
};
const events = [];
for await (const batch of source.read({ uri: file, locator: 'file' }, context)) {
  events.push(...batch.events);
}
console.log(JSON.stringify(groupActions(events), null, 2));
JS
```

The default exports of `@tracemetis/trajectory/claude-code`, `/codex`, `/cursor`,
`/workbuddy` and `/antigravity` provide `TraceSource`; `@tracemetis/trajectory/actions` provides a session
stage from `trace.events` to `trace.actions`.

- **Claude Code** reads transcript messages and content blocks. Tool calls carry
  their names and arguments. Results retain their output, native call ID and
  reported error flag. Recorded thinking stays in separate events.
- **Codex** reads local rollout JSONL starting with `session_meta`, and
  `codex exec --json` streams starting with `thread.started`. Rollouts use
  `response_item` as the transcript and read turn IDs from `turn_context` or
  task-start events. This counts each observation once when the log also contains
  UI event mirrors. Exec streams use tool start/completion records and completed
  agent messages.
- **Cursor** agent transcripts record user prompts, assistant turns and tool calls
  without tool outputs or wall-clock timestamps. The source recovers the workspace
  from the project folder, times user turns from harness stamps, and strips the
  parent history that `subagents/` side chats repeat.
- **WorkBuddy** reads the prompt inside `<user_query>`, keeps harness reminders and
  compaction summaries as context, and marks tool calls with a nonzero exit code or
  an error as failed.
- **Antigravity** reads `transcript_full.jsonl`, one numbered step per line, with the
  title, workspace and parent from the app's `conversation_summaries.db`, read-only.
  The request is the text inside `<USER_REQUEST>`; the app's metadata, reminders and
  compaction checkpoints stay context. Call `k` of step `p` returns in step `p + 1 + k`,
  which both carry as their call ID; a tool sent to the background returns later in a
  message from its task. A rewind numbers its steps again, so steps after one are keyed
  by how many rewinds came before. A conversation started by another agent takes that
  agent's messages as requests; messages from its own subagents are reports.
- **Pi** reads session JSONL that starts with a `session` header carrying the
  working directory. A turn starts at each user message; tool calls pair with
  `toolResult` messages by call ID, and `!` shell commands become bash calls.
  Compaction and branch summaries, extension messages and failed replies stay
  context; model, label and other bookkeeping entries are skipped.
- **Evidence and replay** use a path or file URL for one explicitly supplied
  append-only file. Each event has a half-open UTF-8 byte range into that file.
  Each read captures its end position. An incomplete final record remains pending
  for the next read. A malformed newline-terminated record reports its byte
  position. Pass a previously committed batch cursor as the third argument to
  resume. Group the accumulated events of each session, including earlier reads,
  so late tool results can attach to an earlier action.
- **Grouping** puts consecutive calls of the same tool in one session, agent and turn
  into one action. Writes and plan updates remain separate. Results attach by call ID
  within the same scope. Orphan results have their own action. Reasoning remains
  available in the events for a checker. Each action's ID is its first event's ID.

Each format recorder captures different observations, and a source exposes only
those. Session discovery (`claudeCodeRoots`, `codexRoots`, `cursorRoots`,
`workbuddyRoots`, `antigravityRoots` and the matching `*Head` readers), live watching and end-to-end
analysis are composed by the CLI: `tracemetis sessions`, `tracemetis analyze --watch`
and `tracemetis analyze`.

For an independent attribution check, import `createActionIntentCheck` from
`@tracemetis/core`. It returns a session check that reads `trace.events` and
`trace.actions`. Supply the reviewer's ID, version, execution mode, target
(such as `analysis.snapshot`) and a `check(snapshot, { actions, intents }, context)`
callback returning validation issues. The callback is the point at which to
inspect an association during debugging.

An intent excerpt identifies the reasoning event and its raw source, the next
assistant message or tool call in the same agent and turn, and the action that
contains it. The extractor checks the last three sentences of the last paragraph
for English or Chinese intent cues and marks a fallback to the last sentence
explicitly. A fallback is context for the reviewer and may simply describe an
observation. Blank or redacted reasoning yields no excerpt. Across an append, pass
the full session events and current actions to the check.

## Resume a trajectory

```sh
npm start -- trajectory codex /path/to/rollout.jsonl --work-dir /path/to/work
```

The CLI creates its work directory on first use. It chooses the explicit
`--work-dir` first, then `TRACEMETIS_WORK_DIR`, then `~/.tracemetis`.

For a session recorded in `/home/me/project` with input `sample.jsonl`, the work
directory contains:

```text
projects/-home-me-project/
  sample.events.jsonl
  sample.actions.jsonl
  sample.actions_view.md
  .history/sample/<revision>/
```

Each JSONL line holds one normalized event or grouped action. The Markdown
lists actions in order and leaves reasoning to the independent checker.
Each revision keeps its own files under `.history`; the files at project level
show the latest revision. The CLI reports the action view path in `actionsView`.
The source takes the first absolute working directory the log records. Logs that
omit it (including some Codex exec streams) use the input file's parent directory.
A short hash distinguishes colliding directory names or different input logs with
the same stem in one project.

Repeat the command with the same append-only file and work directory. The CLI selects
the run by the format and absolute input URI, restores its events and actions
and passes the saved cursor to the source. It rebuilds actions for sessions
with new events. Checkers derive intents from the restored prefix and the new
events together. This preserves intent evidence that precedes its action across
a restart. A read with no changes returns the existing revision.

`updateTrajectory(format, file, context, store?)` exposes the same operation
in code. It returns the sessions with their events and actions, the count of
newly read events, and the optional committed checkpoint. Supply a
`LocalArtifactStore` from `@tracemetis/local-store` and close it after use.
Callers choose a stable `context.runId` for each input.

The directory stores full event/action arrays for changed sessions under
`artifacts/<sha256>`. Each `runs/<run-id-hash>/<revision>/checkpoint.json`
records the cursor and references to those files. Each new revision is written
in a temporary directory and published by atomic rename. Readers ignore
temporary entries left by interrupted writes. A failed parse or stale commit
leaves the last committed checkpoint available.

The source checks the input file identity and cursor bounds on resume.
If you replace the log at the same path, run the trajectory command on the new
file with `--work-dir <new-directory>` to rebuild from the beginning.

`tests/checkpoint.test.ts` restarts a Claude Code and a Codex fixture. To repeat the
Codex case with a local single-session rollout that includes readable reasoning and a
later action, set `TRACEMETIS_TEST_CODEX_ROLLOUT` to its path. The test appends to a
temporary copy and compares full actions and check-only intent associations with a
one-shot read.

## Web app and offline pages

`@tracemetis/web` serves the local web app (`tracemetis web`), the temporary viewer
that `analyze` opens, offline pages, and the API and control panel of the analysis
service (`tracemetis serve`). Its `tracemetis.web-export` exporter plugin
has an explicit `store` dependency and renders validated `SessionView` inputs, with
their timeline frames, without reading source paths or invoking a model. The CLI
supplies sessions, analyses and configuration through the `WebHost` interface, and
profiles and service analyses through `AnalysisServiceHost`.
See the [web plugin guide](web/README.md).

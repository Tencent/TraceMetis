# Implementation roadmap

This document tracks implementation status and open work. Checked items are implemented
and covered by tests; unchecked items are open.

## Current state

`tracemetis analyze <format> <session.jsonl> --out <directory>` reads a Claude Code, Codex,
Cursor, WorkBuddy, Antigravity or Pi log, groups its actions, labels the goal tree batch by batch with
program checks and fix rounds, names the boxes, writes the detail cards and exports the
offline page through AnyAgent. Every action resolves to its raw records and stays within
one session, agent and turn; reading a full log and replaying it across an append produce
the same ordered event and action IDs. Recovery, stable goal IDs, late evidence and live
watching have fixture coverage with scripted model adapters, so CI needs no credentials.

Acceptance on real models remains open. Generate the page of a held-out session that
contains a failure or a change of approach, without manual edits. A reader should be able
to identify the task, its outcome and a failed or revised attempt, then open the log entry
that supports each answer. Record wrong or unsupported answers, elapsed time and model
usage, and check box names and results against
[NAMES.md](../packages/cli/standards/en/incremental/NAMES.md), especially for failed
attempts and outcomes known only from an agent's report.

## Evaluation

No model evaluation runner or benchmark dataset is implemented yet. Keep it separate from
the deterministic tests. Dimensions to measure: goal attribution, hierarchy, factual
support, repeatability, cost, latency and reader-task accuracy. Allow defensible
alternative goal structures rather than requiring one exact tree.

Separate development fixtures from held-out traces. Record the dataset revision,
model/provider, prompts, configuration and actual usage. Fixtures should cover multi-turn
changes, parallel agents, failures, retries, unknown outcomes and incremental replay. CI
uses recorded responses; live evaluations need explicit credentials and budgets.

## Known issues

The first real-model run of the ops workflow (Claude, 128 actions, 14 batches of the
earlier 8–14 actions) finished with every batch accepted. It exposed these problems:

- [ ] **Input token usage is not reported.** With Claude on user settings, almost
      every call reports `inputTokens=0` (output tokens look right). The
      input-token budget therefore has no effect, and cost figures in
      `check.json` and the presentation report undercount. Find out whether the
      SDK omits cached input or AnyAgent drops it, then fix accounting before
      any evaluation records usage.
- [ ] **Soft warnings accumulate.** Warnings grew from 4 in the first batch to
      26 in the last, mostly `[要求 6] … 引文在动作 N 里找不到` (a quoted
      passage is not found in the cited action). Determine whether the cause is
      the quote check, the action text shown in `batch.md`, or the model's
      quoting, and whether warnings are counted per batch or for the whole tree.
- [ ] **Claude ignores the SDK system prompt on user settings.** The
      instructions are now inlined into the first prompt
      (`inlineInstructions`). Confirm whether this is an AnyAgent or SDK
      defect and remove the workaround once it is fixed upstream.

## Decisions

- Document reads from `cat`, `sed`, `head` and `tail` skip only sed scripts and
  addresses, so absolute paths and paths such as `src/…` count as reads.
- Thinking effort reaches only Claude (SDK `effort` and CLI `--effort`), CodeBuddy
  (the `--effort` of each turn's session) and the Codex command
  (`model_reasoning_effort`). Codex, Pi and Cursor through AnyAgent ignore it; a
  configured effort has the same limit. Antigravity model names carry their effort, so
  only a configured effort reaches `agy --effort`, for a model named without one.
- Tests pin the earlier 8–14 batches with `--batch-min` / `--batch-max` so the
  multi-batch fixtures keep their shape; the default is 22–34.
- Goal runs and analyses with an older manifest version cannot be resumed; start
  a new output directory.
- Only providers are named. A provider is protocol, address and API key; the
  default and each stage choose an agent, a provider (optional), a model name and
  a thinking effort (optional). A model without a provider uses the agent's own
  login.
- The four configurable stages are `label`, `organize`, `name` and `present`.
  Extracting actions from the log is mechanical and has no agent. User-turn
  decisions belong to `label`. Presentation is a stage, so `analyze` configures
  it like the others.
- Settings stay in `~/.tracemetis/config.json`; the Settings page and
  `tracemetis config` edit the same file. Fields of unreleased development
  versions (`labeler`, `label_model`, `service`, `label_service`, `services`,
  `models`) are rejected as unknown; the retired `reviewer`, `review_service`,
  `review_model` and `engine` are ignored.
- `analyze` always runs its stages through AnyAgent, because presentation needs
  multi-turn conversations. `analyze-goals --engine cli` can still label through
  the Claude or Codex command, one process per call; there is no saved engine
  setting.
- AnyAgent sessions are text-only. An agent is a name and instructions; every
  backend runs without tools, MCP servers or project memory, and a run fails if the
  backend asks for a tool.
- A provider and its model are taken together from the first layer that sets
  either (stage flag, shared flag, saved stage, saved default), so
  `--model claude-opus-5.5` alone runs on the agent's own login. A model on an
  agent's own login is that agent's: a layer that picks another agent does not
  take it from the layers below and runs that agent's default model, while a
  provider and its model carry over. The agent and the effort are each layered
  on their own. Providers come only from the configuration file.
- Command-line flags are kebab-case (`--batch-min`, `--label-model`).
- Resume compares each stage's agent, model, provider, effort and endpoint, not
  service names.
- A configured effort replaces every effort the pipeline would send for that
  stage; without it the pipeline's per-request efforts apply.
- Model names are free text. **Discover models** lists `GET /v1/models` (Anthropic
  or bearer authentication) only as a suggestion.
- Live trees mark only what the last batch changed: new boxes green, updated ones
  blue, with the highlight animation settling on that color.

## Gaps

- [ ] No real-model run of the long-trajectory workflow: the cost and speed of
      high effort on labeling and consolidation, and whether 240 seconds per call
      is enough, are unverified.
- [ ] The Settings page, agent strip and change marks were checked by typecheck,
      build and tests only, not in a browser.
- [ ] Discovery of models was tested against a local server, not against real
      Anthropic, OpenAI or LiteLLM gateways.
- [ ] Progress is reported per step within a batch (grouping, organizing,
      naming), not per model token or per fix round.

## Foundation

- [x] TypeScript/npm workspace package boundaries, discovered and checked from one
      rule file.
- [x] Draft data contracts and six capability interfaces.
- [x] Typed stage graph contracts: artifacts, stages, checks, repair and stage records.
- [x] Multi-session contracts: inputs from several sources, IDs unique across
      sessions, per-input cursors, and session- and collection-scoped stages.
- [x] Draft plugin metadata, configuration and lifecycle interfaces.
- [x] Plugin loading contracts: manifest dependencies, host configuration, leases
      and copy-on-write registry snapshots.
- [x] Explicit registry with duplicate/API-version checks.
- [x] Independent, compile-checked plugin authoring template.
- [x] CLI help/version and explicit failure for unavailable commands.
- [x] Formatting, lint, type checks, boundary tests and CI configuration.
- [ ] Runtime JSON validation and schema publication.
- [ ] Domain invariants and validation diagnostics.
- [ ] Plugin host: configuration loading, dependency binding, atomic load, leases
      and cleanup.
- [ ] Stage runner: plan validation, check scheduling, bounded repair and output reuse.

## First offline vertical slice

- [x] Claude Code, Codex, Cursor, WorkBuddy, Antigravity and Pi source adapters preserving raw evidence references.
- [x] Claude/Codex CLI model clients with isolated contexts, cancellation, reported
      usage accounting, output checks and model-call budgets.
- [x] Deterministic action grouping.
- [x] In-memory intent extraction and action association for independent session checks.
- [x] Ops-based incremental labeling with program checks and bounded fix rounds.
      The `analyze-goals` command runs one ops call
      per batch, user-turn decisions and per-batch naming, with full prefix
      snapshots, change provenance and per-round audit records for both complete
      and growing logs. The independent reviewer was removed.
- [x] Long-trajectory labeling: 22–34
      action batches with quiet probes weighted, a folded tree and working brief
      of constant size, document outlines and snapshots rebuilt from the log,
      `reopen` and `brief` ops, pending expiry, single-call consolidation with
      program guards and rollback, neighborhood naming, per-call effort and a
      240-second call timeout.
- [x] Goal-run checkpoint recovery, append verification, live watching and explicit completion.
- [x] Independent Claude, Codex, Pi, Cursor, CodeBuddy and Antigravity sessions with AnyAgent records under `~/.tracemetis`; user configuration/authentication inherited by default.
- [x] Display and detail stage plugins with AnyAgent conversations; per-node reader
      questions, a Markdown card and its layout in three turns over the node's material. The
      `generate-presentation` command publishes the presentation and offline HTML.
- [x] Local artifact storage, action-stage provenance and trajectory checkpoint recovery.
- [ ] Presentation-stage checkpoint recovery.
      Per-job audit recovery is implemented (completed nodes reused, partial nodes
      restarted); integration with the general committed stage graph remains open.
- [ ] Debug inspection by run, session and revision, including an explicitly selected check's evidence.
- [x] Offline page exporter (`tracemetis export`, `tracemetis.web-export` plugin) with
      evidence navigation, budgeted folding, action attribution, presentation details
      and timeline replay of every committed batch.
- [x] Complete offline `analyze` command with fixed input snapshots, bundled rules,
      model-service preflight, stage recovery and final artifact hashes.
- [ ] End-to-end CLI on held-out logs, without manual content editing.

## Extensibility validation

- [x] Add a second source adapter using the existing core interfaces.
- [ ] Add a second model provider and an independently packaged plugin.
- [ ] Multi-turn and child-agent fixtures with explicit causal links.
- [ ] English/Chinese presentation policies and evaluations.
- [ ] Establish a supported runtime/platform matrix and release policy.
- [ ] Verify packed-package installation before the first npm publication.

## Incremental operation

- [x] Draft stable node identity and reparent/removal rules; split/merge identity policy.
- [x] Bounded analysis calls with an explicit base revision and committed checkpoint result.
- [x] Full committed-view contract and a read-only port for revision-aware polling.
- [ ] Detailed split/merge lineage and optional revision patch contracts.
- [x] Offline batch replay: duplicate, late, partial and interrupted inputs
      (`GoalRun` fixtures for duplicate appends, late evidence, partial records
      and interruption).
- [ ] Runtime identity/reference checks and atomic view publication/readback.
- [ ] Local reanalysis and checkpoint concurrency tests.
- [ ] Test that appends during an update of one trajectory are processed together
      in the next update, using the cursor and goal snapshot committed by the first.
- [x] Live source watching (`analyze-goals --watch`, `analyze --watch`).
- [x] Live viewer updates: committed batches stream to the web app as frames, with
      effects for added, changed, moved and removed blocks.
- [ ] Viewer updates through `CommittedViewReader` once the general stage runner exists.

## Multi-session analysis

- [ ] Session relation contract: resume, fork, child agents stored separately, and
      one task spread over several sessions. Observed links come from sources and
      inferred links from a collection stage, each with its basis and evidence.
- [x] Discovery hints for grouping related sessions, such as project directory and
      parent session.
- [ ] Collection-level presentation and export: sessions as groups, with links
      between their goals.
- [ ] Aggregate view in the viewer.

## Hot reload

- [ ] Reload plugins in long-running hosts (watch mode, viewer, plugin development)
      when their configuration or code changes, rerunning only affected stages.
- [ ] Add the implementation's identity to the stage output reuse key, so changed
      code reruns even without a version bump.
- [ ] Bound memory across reloads, for example by running reloadable plugins in
      worker threads.
- [ ] Evaluate an existing plugin runtime, such as Cordis, for the host
      implementation.

## Trace discovery

- [x] On first launch, and only with the user's consent, scan the disk for agent
      trajectories in every supported format and list them. The user can pick which
      ones to display, or analyze all of them at once. Before a full analysis, warn
      that token usage may be large and show an estimate. The estimate is a formula
      over the size of the loaded data, such as its character count, and is shown
      for reference only. (`tracemetis web`, Sessions page; `tracemetis sessions`.)

## Web service lists

- [ ] Paging on the Sessions and Analyses pages. Today `/api/sessions` and
      `/api/analyses` return every entry; Sessions draws the first 200 rows and adds
      200 more per "Show more" click, and Analyses draws every block. Page on the
      server, keep search, filters, directory groups and per-session analysis blocks
      whole across pages, and keep selections for batch analysis and deletion when
      the page changes.

## Skill edition

- [ ] The release script also produces a skill edition for users who prefer an agent
      skill to the CLI. It extracts the key prompts and scripts from the repository
      and processes them automatically, so the skill is generated, not maintained by
      hand.

Each feature is complete only when its behavioral contract and failure cases are
covered. Successful typechecking alone does not establish analysis correctness.

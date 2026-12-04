# Presentation stages

This package supplies two independently registered `stage` plugins. Both declare
`{ model: 'model' }` and receive a `ModelProvider` from the host.

| Module                             | ID                                | Output                  |
| ---------------------------------- | --------------------------------- | ----------------------- |
| `@tracemetis/presentation`         | `tracemetis.presentation-display` | `presentation.display`  |
| `@tracemetis/presentation/details` | `tracemetis.presentation-details` | `analysis.presentation` |

Both read `analysis.snapshot`, `trace.actions`, `trace.events` and
`presentation.materials`. Details additionally reads `presentation.display` and,
when the host supplies it, `presentation.files` (the files each action wrote and
read, with their contents rebuilt from the log by the trajectory plugin).
Outputs retain the snapshot's IDs, revision and action attribution.

Configure `{ model, directory, concurrency?, maxOutputTokens?, retryOutputTokens?, targets? }`.
`targets` limits the details stage to these goal and constraint IDs (with or without the
`<sessionId>/` prefix, matched by `wantsDetail`); the other nodes keep the card an earlier
run accepted while their material and name are unchanged, else their display text, and no
model call is made for them. Without it every node gets a card. `directory` is
the audit directory; the host must serialize writers to it. Cards are independent, so
`concurrency` of them are written at once: 2 by default (maximum 8). A run that spends its
budget stops at once: the cards not written yet are neither attempted nor reported as failed,
so a resume, which starts with a fresh budget, writes them. Output limits default to 8,000
tokens per call (configurable from 100 to 32,000 via `maxOutputTokens`,
`--call-output-tokens`, or `budget.presentation.maxCallOutputTokens`). An explicitly
larger `retryOutputTokens` cap (at most 32,000) applies only to new attempts of
incomplete jobs; completed results remain reusable. The CLI also exposes
`--retry-output-tokens` and `budget.presentation.retryOutputTokens` for recovery. The CLI registers
the stages explicitly; general plugin configuration loading is still separate
work. The CLI binds AnyAgent; embedding hosts may inject another provider with
`openConversation(context)`.

## Workflow and wire format

`locales/<language>/prompts/` holds the four prompts, `display`, `questions`, `card` and
`restructure`, in English and Chinese, chosen by locale. `npm run locales` compiles
`locales/` into `src/locales.gen.ts`. `restructure` ends by asking for the card between
`<card>` and `</card>`.

1. **Display:** one independent conversation sees the fixed tree, actions and
   reference materials, and returns all short titles, conclusions and version
   labels as JSON. Validation checks coverage, lengths, evidence references and
   that result numbers occur in the supplied text. ASCII counts as half a
   character. When the goal run already wrote box names and results
   (`display.json`, the `NAMES.md` format), `presentationFromNames` builds this
   layer from them without a model call: the name becomes the title, and the
   result becomes the summary claim with the goal's outcome evidence. `analyze`
   uses this path.
2. **Reader questions:** one new conversation per node, with no system prompt.
   The first message is the node's material, `---`, and the questions prompt
   with the node's name filled in. The material is built by `src/pack.ts`: the node's fields, its next level, its actions with intents and
   commands, the actions of the levels below, the files its actions wrote (up to
   30,000 characters each, 60,000 in all) and the names of other related files.
3. **Card:** the same conversation answers those questions in free Markdown.
4. **Layout:** the same conversation lays the card out again in Markdown. The
   text between `<card>` and `</card>` becomes the node's card: one section
   without a heading and one `markdown` block.

The checks are format only. A reply to the first two turns must not be empty,
and the third must contain the tags. A failed check is sent back once in the same
conversation; if it fails again the card fails and a resumed run writes it again.
The whole reply is never used in place of the tagged card. There is no fact or
evidence check. The audit directory keeps `questions.md`, `card.md` and
`restructured.md`, the three replies as written.

Agents have tools disabled and distinct native sessions.

## Recovery and audit

Each job stores its input hash, numbered attempts, complete requests/responses,
conversation/invocation IDs, validation results and accepted result hash.
Completed jobs are revalidated and reused. An interrupted node keeps its attempt
and restarts all three turns in a **fresh** conversation. Partial native-session
resume is not implemented here. Changed inputs, prompts or accepted content are
rejected instead of silently reusing stale text.

The CLI requires a fresh `--run-dir`, or explicit `--resume` with matching inputs,
client, model and service binding. A `.running` lock prevents concurrent writers;
remove a stale lock only after verifying its recorded process has stopped.
AnyAgent records stay under `~/.tracemetis/agents/` (or `--state-dir`), separately
from shareable run artifacts. Credentials are not written into the audit manifest.
When using native authentication instead of a named service, the manifest records
native mode; changes to external native configuration cannot be detected.

Final `Presentation` and HTML are emitted only after every target node passes. Individual
files are atomically replaced, but the two-file publication is not a transaction.
The final report counts saved responses and failed requests, including repairs
and older attempts. Token figures cover returned responses; usage missing from
failed SDK calls is marked incomplete. Gateways may report zero input tokens.

Model selection is optional: absent overrides use the Agent’s user configuration
and authentication. Native configuration and transcript locations are unchanged
by `--state-dir`.

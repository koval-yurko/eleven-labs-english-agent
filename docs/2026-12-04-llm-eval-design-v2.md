# LLM evaluation, design v2: prompt sync, eval package, dataset skills

Status: **approved and built (2026-12-05).** Section 14 lists where the build differs from the plan,
section 15 the OCP Claude proxy that the judge and the word jobs use. Results:
`docs/2026-12-06-llm-eval-gemma-4-12b-vs-sonnet.md`.

- Revision 2 moved the eval logic out of the skill and into the package. In revision 1, the eval code
  lived in the skill folder, so an eval run depended on the skill.
- Revision 3 records 2 decisions from the review: the LLM adapters move from the worker into a new
  package `packages/llm` (decision 4), and the skill reads the database with its own Supabase client
  (decision 7).

## 1. The 4 rules

This design follows 4 rules from the reviews on 2026-12-04 and 2026-12-05:

1. **The prompt sync knows nothing about evaluation.** It pushes a prompt version to LangSmith when
   the version is new or its text changed. Nothing else.
2. **The eval logic is code in one separate package, `packages/eval`.** An npm script runs it. It
   needs no skill. It serves several datasets, each with its own target and scoring (a **suite**).
3. **Skills create datasets and analyze results.** How to fetch the test data from our database and
   how to read the experiments live in a skill. A skill is never needed to run an eval.
4. **The server and the worker hold no evaluation logic.** The eval package and the worker share the
   LLM adapters through `packages/llm`. The skill does not use the server's code.

## 2. The 3 parts

```mermaid
flowchart TB
  subgraph A["A · Prompt sync — packages/server/src/agent/"]
    sync["pnpm sync:prompts"]
  end
  subgraph C["C · Dataset skill — .claude/skills/eval-tutor-turns/"]
    build["build: DB → examples"]
    analyze["analyze: experiments → report"]
  end
  subgraph B["B · Eval package — packages/eval"]
    core["core: runner, evaluators, mirror, summary"]
    suite["suite tutor-turns: schema, target, rubric"]
  end
  subgraph ls["LangSmith"]
    hub["Prompt Hub"]
    sets["Datasets"]
    exps["Experiments"]
  end
  sync -- "push new or changed versions" --> hub
  build -- "mirror examples" --> sets
  run["pnpm eval tutor-turns"] --> suite
  suite --> core
  core -- "read examples" --> sets
  core -- "read pinned prompts" --> hub
  core -- "store runs + scores" --> exps
  analyze -- "read" --> exps
```

| Part | Where | Started by | Knows about | Does not know about |
|---|---|---|---|---|
| A · Prompt sync | `packages/server/src/agent/` | `pnpm sync:prompts` | the prompt registry, the Prompt Hub | evaluation, datasets |
| B · Eval package | `packages/eval` | `pnpm eval <suite>` | LangSmith datasets and experiments, prompt commits, each suite's target and scoring | the database, lessons, skills |
| C · Dataset skill | `.claude/skills/eval-<suite>/` | Claude (the skill), or its own scripts | where one dataset's data comes from, which records are trustworthy, how to read the results | how a run works |
| LLM adapters | `packages/llm` | `createLlmFor`, the LLM profiles, the Claude and OpenAI-compatible adapters, the tool definitions | evaluation, lessons, the database |

**The parts meet in LangSmith only.** The skill writes the dataset, the package reads it. The sync
writes prompt commits, an example refers to one by name and hash (`tutor-words-4-5:a59fc690`).

**The contract between a skill and the package is the suite's schema.** The suite exports the shape
of one example (`inputs` and `reference`). The skill builds examples of that shape. The package
checks each example against the schema before a run.

## 3. Who may import whom

```mermaid
flowchart TB
  skill[".claude/skills/eval-tutor-turns<br/>(workspace package)"]
  evalp["packages/eval"]
  worker["services/voice-worker"]
  server["packages/server<br/>@tutor/server"]
  llmp["packages/llm<br/>@tutor/llm<br/>createLlmFor · tool definitions"]
  shared["packages/shared"]
  db[("Supabase")]

  skill -- "suite schema, mirrorDataset" --> evalp
  skill -- "own client, read only,<br/>owner_id filter" --> db
  evalp -- "suite target" --> llmp
  worker -- "lessons" --> llmp
  worker --> shared
  server --> shared
  server --> db
  evalp x-. "never imports" .-x worker
  evalp x-. "never imports" .-x server
```

- **The eval package never imports the server, the worker or a skill.** An ESLint
  `no-restricted-imports` rule in `packages/eval` bans `@tutor/server`, `voice-worker` and `.claude/`.
  So a run reads only LangSmith.
- **Only a suite may import `@tutor/llm`.** The `tutor-turns` target must send the same request a
  lesson sends, so it uses the same `createLlmFor` and tool definitions as the worker. A second ESLint
  rule bans `@tutor/llm` in `src/core/`, so the core stays generic.
- **The skill may import the eval package**, for the suite schema and `mirrorDataset`. It does not
  import the server. The eval package never imports the skill.
- **The server gets no new code. The worker loses code:** its LLM adapters move to `packages/llm`
  (section 5).

**Why the skill folder is a workspace package.** The workspace sets `hoistingLimits: workspaces`,
so there is no shared `node_modules` at the root. A script outside a workspace package cannot import
`@supabase/supabase-js` or the eval package. So the skill folder gets its own `package.json`, and
`pnpm-workspace.yaml` gets one glob: `.claude/skills/eval-*`. This also brings the skill's scripts
into `pnpm typecheck` and `pnpm lint`.

## 4. Part A: prompt sync

```mermaid
flowchart LR
  reg["registry version<br/>words-4.5 prompt text"]
  name["LangSmith name<br/>tutor-words-4-5"]
  q{"latest commit<br/>has the same text?"}
  skip["do nothing"]
  push["push a new commit<br/>description: repo commit 74fdce6"]
  reg --> name --> q
  q -- "yes" --> skip
  q -- "no, or no prompt yet" --> push
```

- **Where:** `packages/server/src/agent/sync-langsmith-prompts.ts`, next to `sync-agents.ts`, because
  the prompt registry lives there. Commands: `pnpm sync:prompts` and `pnpm sync:prompts:plan` (shows
  what would be pushed, pushes nothing).
- **What it pushes:** every version in the registry (decision 2), one LangSmith prompt per version.
  A prompt is the system prompt with `{{items_list}}` as a mustache variable, then a `messages`
  placeholder. With this shape the Playground can run it.
- **When it pushes:** only when the version is new or its system text changed. The commit hash is a
  content hash, so equal texts never make a new commit.
- **What it does not do:** it never deletes a prompt and never edits a commit. A removed version stays
  in LangSmith, so old dataset examples can still read their prompt.
- **Traceability:** each commit description names the git commit it came from.
- **The repository stays the source of truth.** As with `sync:agents`, nobody edits these prompts in
  LangSmith.

## 5. The LLM adapters (`packages/llm`)

The worker and the eval suite must send a model exactly the same request. So the code that builds
and sends that request moves out of the worker into its own package, and both import it.

```text
packages/llm/                 # @tutor/llm: deps @livekit/agents (a link, see below), @anthropic-ai/sdk, zod
├── src/
│   ├── llm-profiles.ts       # from the worker, unchanged: LLM_PROFILES, resolveLlmProfile, createLlmFor
│   ├── claude-llm.ts         # from worker claude-llm.ts: ClaudeLLM, DEFAULT_MODEL
│   ├── claude-request.ts     # from worker claude-request.ts: message build, cache control, thinking
│   ├── openai-compat-llm.ts  # from worker openai-compat-llm.ts: OpenAiCompatLLM
│   └── tools.ts              # name, description and zod schema of add_words_to_collection and lesson_complete
```

- **The tool definitions split in 2.** `packages/llm` holds what the model sees: the name, the
  description and the parameter schema. The worker keeps what the tool does (`execute`: the post to
  the API, the playout wait), because that needs the worker's `Backend` and session. The eval target
  gives each tool an `execute` that only records the call.
- **The worker changes its imports only.** `agent.ts`, `smoke.ts` and `check.ts` import from
  `@tutor/llm`. Behaviour stays the same; `pnpm --filter voice-worker check` and a smoke lesson prove it.
- **One `@livekit/agents` instance.** With `hoistingLimits: workspaces`, pnpm gives every package
  its own copy of a dependency. A second copy breaks the worker without an error: it checks
  `this.llm instanceof LLM`, and it loads the native library twice. So `packages/llm` and
  `packages/eval` declare `"@livekit/agents": "link:../../services/voice-worker/node_modules/@livekit/agents"`:
  a symlink to the worker's copy. `pnpm eval:check` asserts the single instance.
- **The LiveKit Cloud build includes the new package.** The root `Dockerfile` copies `packages/llm`
  like `packages/shared`.
- **The parent card.** `llm-profiles.ts` and `openai-compat-llm.ts` also change on the parent card
  (the Gemma profile, `x-api-key`). The move is a pure `git mv` with no content change, so git's
  rename detection carries those changes to `packages/llm/src/` when the branches merge.

## 6. Part B: the eval package (`packages/eval`)

```text
packages/eval/
├── package.json          # @tutor/eval: deps langsmith, @anthropic-ai/sdk, zod, @tutor/llm
├── eslint.config.js      # bans @tutor/server, voice-worker, .claude/; bans @tutor/llm in src/core/
├── src/
│   ├── core/             # generic, serves every suite
│   │   ├── run.ts        # runExperiment: one experiment per candidate
│   │   ├── evaluators.ts # llmJudge(rubric), latency(), sameSet(field)
│   │   ├── prompts.ts    # pinnedPrompt("name:hash"), fill(vars)
│   │   ├── dataset.ts    # mirrorDataset (used by skills to upload)
│   │   └── summary.ts    # table per candidate, exit 1 if a judge call failed
│   ├── suites/
│   │   └── tutor-turns/  # one folder per dataset
│   │       ├── schema.ts # the example shape (zod): inputs, reference
│   │       ├── target.ts # one example → one request through @tutor/llm createLlmFor
│   │       ├── rubric.ts # what the judge scores for a tutor reply
│   │       └── index.ts  # the suite: dataset name, splits, target, evaluators
│   └── cli.ts            # pnpm eval <suite> [--models a,b] [--split s] [--no-judge] [--dry-run]
└── scripts/check.ts      # asserts on the core and each suite (no network)
```

**Commands** (root `package.json`):

| Command | What it does | LLM calls |
|---|---|---|
| `pnpm eval tutor-turns --models gemma-4-12b` | one LangSmith experiment per candidate, then the summary table | candidates + judge |
| `pnpm eval:plan tutor-turns` | reads the dataset, checks every example against the schema, rebuilds every request from its prompt commit, prints what a run would send | none |
| `pnpm eval:check` | the asserts in `scripts/check.ts` | none |

- **A run reads only LangSmith.** It needs `LANGSMITH_API_KEY`, the candidates' keys and
  `ANTHROPIC_API_KEY` for the judge. It does not need the database or a skill.
- **A suite is code, not data.** It names its dataset, its target and its evaluators. Adding a suite
  means adding one folder under `src/suites/` and one line in the suite list.

## 7. Part C: the dataset skill

One skill per dataset. The first one is `eval-tutor-turns`, for the dataset `tutor-lesson-turns`.
It has 2 jobs: create the dataset and analyze the results.

```text
.claude/skills/eval-tutor-turns/
├── SKILL.md            # what the dataset measures, how to build it, how to read results, privacy
├── package.json        # deps @tutor/eval (schema, mirrorDataset), @tutor/shared, @supabase/supabase-js, langsmith
├── src/
│   ├── db.ts           # the Supabase client and ownedRows(table, owner): select only, owner_id always set
│   ├── fetch.ts        # read lessons, lesson_items, words, lesson_sessions, livekit_turn_ledger
│   ├── prompts.ts      # the prompt text of a version: read from the LangSmith Prompt Hub, not the server
│   ├── rules.ts        # lessonReject, turnRequest: which recorded turn is a trustworthy reference
│   └── examples.ts     # turns → examples of the suite's schema
└── scripts/
    ├── check.ts        # asserts on rules.ts and db.ts (no network)
    ├── build.ts        # fetch → rules → examples → mirrorDataset (--dry-run = plan)
    └── analyze.ts      # read the experiments: scores per split, worst turns, side-by-side examples
```

**`SKILL.md`** tells Claude how to:

- rebuild the dataset from the database, and when to do it;
- decide if a recorded turn is a trustworthy reference;
- read an experiment and write the dated report in `docs/`;
- keep learner data out of git.

**How the skill reads the database (decision 7).** The skill has its own Supabase client. It uses
`SUPABASE_URL` and the service-role key from `services/api/.env`, as the server's CLI jobs do.
Because the service-role key passes RLS, the skill must enforce ownership itself:

- every read goes through one function, `ownedRows(table, owner)`, which always adds
  `.eq("owner_id", owner)`; no other code in the skill calls the client;
- the client only selects; the skill has no insert, update, delete or RPC call;
- `check.ts` asserts both rules on a fake client;
- the owner comes from `--owner` or `EVAL_OWNER_ID`, and the build stops when it is missing.

The skill then depends on the table and column names (`supabase/migrations/`). A migration that
renames a column breaks the build, not the product. The build fails loudly when a column is missing.

**Where the prompt and the version's facts come from.** The skill does not import the server's
prompt registry. It reads the version's latest Prompt Hub commit, which part A keeps equal to the
repository, and the version's facts from the prompt's tags: `livekit` (a version the worker runs)
and `auto-continue` (a chunked lesson: a 640-token cap and the `lesson_complete` tool).

The skill's scripts have npm scripts too, so you can run them without Claude:
`pnpm --filter @tutor/eval-tutor-turns dataset` / `dataset:plan` / `analyze` / `check`. No eval run
depends on them.

## 8. The full cycle

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant SK as skill eval-tutor-turns
  participant DB as Supabase (read only)
  participant LS as LangSmith
  participant P as packages/eval
  participant W as @tutor/llm createLlmFor
  participant M as candidate model
  participant J as judge Opus 5.5

  Note over You,LS: Create the dataset (skill, only when the data changes)
  You->>SK: build the tutor-turns dataset
  SK->>DB: own client, select only, owner_id filter
  SK->>LS: read prompt commits, check each lesson's prompt
  SK->>SK: rules + examples: 155 turns to 37 examples
  SK->>LS: mirrorDataset: add, update in place, remove

  Note over You,J: Run the eval (npm script, no skill)
  You->>P: pnpm eval tutor-turns --models gemma-4-12b
  P->>LS: read examples and pinned prompts
  loop each candidate, each example
    P->>W: createLlmFor(candidate).chat(request)
    W->>M: the same request a lesson sends
    M-->>W: streamed reply
    W-->>P: text, tool calls, timings
    P->>J: llmJudge with the suite's rubric
    J-->>P: scores 1 to 5 + note
    P->>LS: run + scores
  end
  P-->>You: summary table, exit 1 if a judge call failed

  Note over You,LS: Analyze (skill)
  You->>SK: analyze the latest experiments
  SK->>LS: read runs and scores
  SK-->>You: dated report in docs/
```

## 9. Adding another dataset

| You create | Where |
|---|---|
| a suite folder: `schema.ts`, `target.ts`, `rubric.ts`, `index.ts` | `packages/eval/src/suites/<name>/` |
| a skill: `SKILL.md`, `fetch.ts`, `rules.ts`, `examples.ts`, `build.ts`, `analyze.ts` | `.claude/skills/eval-<name>/` |

You reuse the core: the runner, the evaluators, the mirror, the prompt reader and the summary. The
server, the worker, `packages/llm` and the prompt sync do not change.

## 10. What moves where

| Today (uncommitted) | After this design |
|---|---|
| `packages/server/scripts/sync-langsmith-prompts.ts` | `packages/server/src/agent/sync-langsmith-prompts.ts`, no evaluation code |
| `packages/server/src/langsmith-eval.ts` | prompt build → part A; `mirrorDataset` → `packages/eval/src/core/dataset.ts` |
| `packages/server/src/llm-eval-data.ts` | skill `src/db.ts` + `src/fetch.ts` + `src/rules.ts` (own Supabase client) |
| `packages/server/scripts/llm-eval-dataset.ts` | skill `scripts/build.ts` + `src/examples.ts` |
| `packages/server/scripts/check-llm-eval.ts` | skill `scripts/check.ts` |
| `packages/shared/src/tutor/llm-eval.ts` | types → suite `schema.ts`; `systemTemplateOf` / `fillSystemPrompt` → `core/prompts.ts` |
| `services/voice-worker/src/llm-eval.ts` | target → suite `target.ts`; runner, judge, summary → `core/` |
| `services/voice-worker/src/llm-profiles.ts`, `claude-llm.ts`, `claude-request.ts`, `openai-compat-llm.ts` | `packages/llm/src/` |
| tool name, description and schema in `save-words-tool.ts`, `lesson-complete-tool.ts` | `packages/llm/src/tools.ts`; `execute` stays in the worker |
| adapter asserts in `services/voice-worker/src/check.ts` | stay there (they test the worker's use of `@tutor/llm`) |
| `langsmith` dependency in `services/voice-worker` | removed |
| `.local/llm-eval/` | `.local/eval/tutor-lesson-turns/` |

After the move, `packages/server`, `packages/shared` and `services/voice-worker` hold no evaluation
code, and the worker holds no LLM adapter. LangSmith keeps its names: the prompts `tutor-words-4-*` and the dataset `tutor-lesson-turns`
stay as they are, so nothing is uploaded again.

## 11. Data and privacy

These rules do not change:

- **The database is only read, and only by the skill.** Every query filters `owner_id` through the
  skill's `ownedRows`, and `check.ts` tests that rule.
- **What goes to LangSmith:** lesson words with their Russian translations, learner turns, Sonnet's
  replies, candidate replies and scores. No owner id.
- **What a model API receives:** a candidate endpoint, including a custom one, gets the same request
  a lesson sends. That includes the words and the learner's turns.
- **Git receives no learner data.** The local copy is under `/.local/`. A report in `docs/` quotes
  at most 3-5 example turns, as the card asks.

## 12. Decisions

Decisions 4 and 7 are decided (2026-12-05). The others have my recommendation first and wait for
your approval.

1. **Where the prompt sync lives.** Recommended: `packages/server/src/agent/`, a separate command
   `pnpm sync:prompts`. Alternative: run it inside `pnpm sync:agents`. Against: `sync:agents` then
   also needs a LangSmith key.
2. **Which versions the sync pushes.** Recommended: every version in the registry. Alternative:
   LiveKit versions only, because only they are evaluated today.
3. **The package.** Recommended: `packages/eval`, named `@tutor/eval`, with `src/core/` (generic) and
   `src/suites/<name>/` (one per dataset).
4. **How a suite reaches the LLM adapters. Decided:** move them into a new `packages/llm`
   (section 5), used by the worker and the eval suite. Rejected: a deep import of the worker from the
   eval package (a package that depends on a service), and calling the models without the worker's
   adapters (the eval would no longer measure what a lesson sends).
5. **One skill per dataset.** Recommended: `.claude/skills/eval-tutor-turns/`, one folder per dataset.
   Alternative: one skill `eval` with one subfolder per dataset.
6. **The skill folder is a workspace package.** Recommended, and needed for its build and analyze
   scripts (section 3).
7. **How the skill reads the database. Decided:** a Supabase client in the skill, select only, every
   read through `ownedRows` (section 7). Rejected: the `@tutor/server` read functions, so the skill
   does not depend on the server.
8. **The judge's LLM access.** Built: the OCP proxy when `CLAUDE_OCP_URL` + `CLAUDE_OCP_KEY` are set
   (section 15), else the Anthropic SDK, both in `core/evaluators.ts`. Not LangChain: its structured
   output forces a tool choice, which the 5.5 models and the proxy refuse.
9. **Root commands.** Recommended: `pnpm sync:prompts` / `:plan`; `pnpm eval <suite>` /
   `pnpm eval:plan <suite>` / `pnpm eval:check`. The skill's build and analyze stay inside the skill
   package and its `SKILL.md`.

## 13. Not in this design

- **The turn ledger fix** in the worker (one record per LLM request). It would give many more clean
  examples, but it is a change to the product, not to the evaluation.

Related: `docs/2026-12-02-livekit-own-llm-stt-tts-endpoints.md` (the custom endpoints, Gemma),
`docs/2026-12-06-llm-eval-gemma-4-12b-vs-sonnet.md` (the results). The rules that choose the examples
are in `.claude/skills/eval-tutor-turns/SKILL.md` and its `src/rules.ts`.

## 14. As built (2026-12-05)

Where the build differs from the plan above, and what was checked.

- **`@livekit/agents` is a link to the worker's copy** in `packages/llm` and `packages/eval`
  (section 5). Found while building: a normal dependency gave the worker 2 LiveKit instances.
- **The adapter asserts stay in the worker's `check.ts`.** They test the adapters through
  `@tutor/llm`; moving them would split one test harness for no gain.
- **The skill uses `@tutor/shared`** (the kickoff and continue messages, `formatItemsList`,
  `sanitizeTranscript`, the `TurnRecord` type). It is the pure core, so this keeps rule 4.
- **The skill reads version facts from Prompt Hub tags** (section 7), so `pnpm sync:prompts` writes
  the tags `tutor`, the provider, the version and `auto-continue`.
- **The skill's package and its `package.json` are not in the worker image** (`.claude` is in
  `.dockerignore`). The frozen install tolerates a missing workspace member (measured on pnpm 11.20).

Checked:

- `pnpm typecheck` (10 packages) and `pnpm lint` pass. `pnpm --filter voice-worker check`: 208
  properties hold. `pnpm check:shared`: 17 passed.
- Plain Node (the `lk agent console` runner) loads the worker's tools and `@tutor/llm` with one
  LiveKit instance.
- The root `Dockerfile` builds (linux/arm64; the amd64 build under emulation hits a known libuv
  crash after the install). In the image, `packages/llm` links the worker's `@livekit/agents` and
  the worker loads one instance.
- `pnpm sync:prompts`: pushed the 6 older versions, tagged all 12; a rerun reports 12 unchanged.
- `pnpm --filter @tutor/eval-tutor-turns dataset`: 37 examples from 155 turns of 11 lessons; the
  mirror reports 37 unchanged, so the skill rebuilds exactly the dataset the old code built.
- `pnpm --filter @tutor/eval-tutor-turns check` fails when the `owner_id` filter is removed from
  `ownedRows`.
- `pnpm eval:plan tutor-turns`: 37 examples match the schema, 37 requests rebuilt from 6 prompt
  commits, no LLM call. `pnpm eval:check` passes.

Later (2026-12-06), after the rebase on the Gemma work (#7): the Gemma profile and its tool-first
`lesson_complete` text are in `packages/llm`; the worker check holds 233 properties. Real runs with
the judge on the proxy, and `analyze` on them, are in the results report. `analyze.ts` uses
`client.runs.query` (langsmith ^0.14), because `listRuns` (`POST /runs/query`) stops on 2027-01-31.

## 15. The OCP Claude proxy

`CLAUDE_OCP_URL` (e.g. `https://ocp.kovalchuk.win/v1`) + `CLAUDE_OCP_KEY` (Bearer) in
`packages/eval/.env` and `services/api/.env` (gitignored; also set on Vercel for `api`). It is Claude
Code behind the OpenAI Chat Completions API, on a Claude subscription. Measured on 2026-12-05/06:

| Check | Result |
|---|---|
| Routes | `GET /v1/models`, `POST /v1/chat/completions`. No `/v1/messages`. No key: 403. |
| Models | `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-opus-4-5`, `claude-sonnet-4-6` answer. `claude-sonnet-4-5` is listed but fails (500): the list is not proof. |
| System prompt, JSON schema | Respected. `response_format: json_schema` returns the JSON as text. |
| Tools | A forced `tool_choice` gets 400 ("cannot return tool_calls"). Treat tool calls as unsupported. |
| `max_tokens` | Ignored. |
| Streaming, usage | Not real: the whole reply comes in 1 chunk at the end; tokens are always 0. An error comes first as content text. |
| Latency | 2-3 s for a short reply; long tutor replies 5-30 s. |
| Quota | 100 requests per key per day (HTTP 429 `quota_exceeded`). |

How it is used:

- **The judge** (`ocpAsk` in `core/evaluators.ts`): `fetch`, no new dependency; a non-200 or `error`
  body throws, so the turn counts as not judged and the run exits 1.
- **The word jobs** (`getStructuredModel` in `packages/server/src/llm.ts`, levels and details):
  `ChatOpenAI` with `method: "jsonSchema"`. The lexicon job stays on the Anthropic Batches API.
- **`ocp:<model>` candidates** (`packages/eval/src/suites/tutor-turns/target.ts`), eval only, never
  in the worker's registry: quality only, because TTFT equals the total time and tokens are 0. They
  make 1 try with a 3 min timeout: LiveKit's default (10 s to the first byte, 3 retries) cut long
  replies and spent the quota. A run costs 2 requests per example (candidate + judge), 74 for the
  dataset.
- **Not for real lessons:** a lesson needs real streaming and latency.

Risks: the subscription's terms for automated use; the proxy is one more place that sees learner text
(lesson words and turns in the judge prompt).


# Offline LLM evaluation: architecture

Status: **superseded on 2026-12-05** by `docs/2026-12-04-llm-eval-design-v2.md` (eval code in
`packages/eval`, LLM adapters in `packages/llm`, dataset build and analysis in the skill
`.claude/skills/eval-tutor-turns/`). The file paths and commands below are the old ones; the rules
that choose the examples (sections 5 and 6) still hold, now in the skill's `src/rules.ts`.

The evaluation answers one question: does a candidate LLM teach a lesson as well as Claude Sonnet,
and is it fast enough for voice? It replays real lesson requests to each candidate and compares the
replies with what Sonnet really said.

Each section below is one diagram and a few notes. Read them in order:

1. [The big picture](#1-the-big-picture): what runs where, and what it talks to
2. [Code structure](#2-code-structure): which file imports which
3. [One full run](#3-one-full-run): the steps in time order
4. [The prompt](#4-the-prompt): from the repository to the request
5. [Choosing the examples](#5-choosing-the-examples): which recorded turns are trustworthy
6. [A merged lesson start](#6-a-merged-lesson-start): the one case that is recovered
7. [Evaluating one example](#7-evaluating-one-example): the request, the scores, the judge
8. [What is stored where](#8-what-is-stored-where): the objects, and where each kind of data goes

Then: [how to run it](#9-how-to-run-it), [points to review](#10-points-to-review), [checks done](#11-checks-done).

## 1. The big picture

```mermaid
flowchart TB
  subgraph src["Sources"]
    direction LR
    repo["Repository<br/>src/agent/prompts/<br/>words-4.0 … 4.5"]
    db[("Supabase, read only<br/>livekit_turn_ledger · lesson_sessions<br/>lessons · lesson_items · words")]
  end
  subgraph mac["Your Mac: CLI scripts, run by hand"]
    direction LR
    s0["step 0<br/>pnpm prompts:langsmith<br/>only after a prompt change"]
    s1["step 1<br/>llm-eval:dataset<br/>packages/server"]
    s2["step 2<br/>llm-eval<br/>services/voice-worker"]
  end
  subgraph ls["LangSmith"]
    direction LR
    hub["Prompt Hub<br/>tutor-words-4-0 … 4-5"]
    set["Dataset<br/>tutor-lesson-turns<br/>37 examples"]
    exp["Experiments<br/>one per candidate per run"]
  end
  subgraph llm["Model APIs"]
    direction LR
    claude["Anthropic API<br/>Sonnet 5.5 candidate · Opus 5.5 judge"]
    custom["Custom endpoint<br/>e.g. LLM-A Gemma 4 12B"]
  end
  repo -- "prompt text" --> s0
  db -- "lessons + turns,<br/>owner_id filter" --> s1
  s0 -- "1. push commit" --> hub
  hub -- "2. latest hash" --> s1
  s1 -- "3. mirror examples" --> set
  set -- "4. examples" --> s2
  hub -- "5. pinned prompt" --> s2
  s2 -- "6. requests + judge calls" --> llm
  s2 -- "7. replies + scores" --> exp
```

- Everything runs as a script on your Mac. The deployed API (Vercel), the deployed worker (LiveKit
  Cloud) and the phone take no part.
- The database is only read. Every query filters `owner_id`.
- LangSmith holds all shared state: the prompts, the dataset and the results. The local folder
  `.local/llm-eval/` holds only a copy of the dataset (gitignored).
- Step 0 is needed only after a prompt change. `pnpm eval:llm` runs steps 1 and 2.

## 2. Code structure

```mermaid
flowchart TB
  subgraph worker["services/voice-worker — no database access"]
    s2["src/llm-eval.ts<br/>step 2: evaluate()"]
    prof["src/llm-profiles.ts<br/>createLlmFor()"]
    tools["src/save-words-tool.ts<br/>src/lesson-complete-tool.ts"]
  end
  subgraph server["packages/server — @tutor/server, holds the database access"]
    scripts["scripts/<br/>sync-langsmith-prompts.ts<br/>(step 0)<br/>llm-eval-dataset.ts<br/>(step 1)<br/>check-llm-eval.ts<br/>(rule test)"]
    lse["src/langsmith-eval.ts<br/>buildTutorPrompt() · latestTutorPrompt()<br/>mirrorDataset()"]
    data["src/llm-eval-data.ts<br/>loadLiveKitLessons()<br/>lessonReject() · turnRequest()"]
  end
  subgraph shared["packages/shared — @tutor/shared, pure, no dependencies"]
    contract["src/tutor/llm-eval.ts<br/>types: EvalLesson · EvalInputs · EvalReference<br/>systemTemplateOf() · fillSystemPrompt()"]
  end
  s2 -- "imports" --> prof
  s2 -- "imports" --> tools
  scripts -- "imports" --> lse
  scripts -- "imports" --> data
  s2 -- "imports" --> contract
  lse -- "imports" --> contract
  data -- "imports" --> contract
  s2 x-. "never imports (CLAUDE.md)" .-x server
```

- **The rule that shapes everything:** the worker never imports `@tutor/server`. Only the API may
  depend on it (CLAUDE.md). So the server half and the worker half share only 2 things: the
  contract in `@tutor/shared` and the data in LangSmith.
- The worker half uses the worker's own LLM adapters (`createLlmFor`) and the real tool
  definitions. So a candidate gets the same request it would get in a lesson.
- All database access and all reference rules are in the server half. The rules are pure
  functions, so `check-llm-eval.ts` tests them without a database.

## 3. One full run

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant DS as step 1 llm-eval:dataset
  participant DB as Supabase
  participant LS as LangSmith
  participant EV as step 2 llm-eval
  participant C as Candidate LLM
  participant J as Judge Opus 5.5

  You->>DS: pnpm eval:llm
  DS->>DB: read 35 lessons, 155 turns (owner_id filter)
  DS->>LS: latest commit of each prompt
  Note over DS: keep trustworthy turns only: 155 to 37 (section 5)<br/>check each pinned prompt against the repository
  DS->>LS: mirror dataset tutor-lesson-turns (add, replace, remove)
  You->>EV: pnpm starts step 2 when step 1 succeeded
  EV->>LS: list the 37 examples
  loop each candidate, e.g. claude-sonnet-5-5, custom-gemma-4-12b:no-tools
    EV->>C: wake-up call, timed as the cold start
    loop each example, one at a time
      EV->>LS: pull the pinned prompt (once per commit)
      EV->>C: the request (section 7)
      C-->>EV: streamed reply
      EV->>J: judge the reply against Sonnet's (skipped if Sonnet's reply has no text)
      J-->>EV: 5 scores 1 to 5 and a note
      EV->>LS: run + scores into this candidate's experiment
    end
  end
  EV->>You: summary table, one row per candidate: judged n/m, scores, TTFT p50/p95
  Note over EV,You: exit code 1 if any judge call failed
```

- `pnpm eval:llm:plan` runs the same path with no LLM call. It runs the rule test, prints every
  accept or reject decision of step 1, and makes step 2 rebuild every request from its prompt.
- The candidates run one after another, and the requests run one at a time. Parallel requests would
  slow each other down and make the speed numbers wrong.

## 4. The prompt

```mermaid
flowchart TB
  a["src/agent/prompts/words-4.5.ts<br/>system prompt with {{items_list}}"]
  b["Prompt Hub: tutor-words-4-5<br/>commit a59fc690"]
  c["step 1 builds the example inputs<br/>prompt: tutor-words-4-5:a59fc690<br/>items_list: 1. ubiquitous / ru: вездесущий …"]
  e{"step 1 check: template of a59fc690<br/>filled with items_list =<br/>the prompt rebuilt from the repository?"}
  stop["stop step 1, upload nothing"]
  up["example stored in tutor-lesson-turns,<br/>pinned to a59fc690"]
  w["step 2: pull a59fc690, systemTemplateOf,<br/>fillSystemPrompt(items_list)<br/>= the same system message the lesson sent"]
  edit["later: words-4.5.ts is edited<br/>step 0 pushes commit b1c2…"]
  keep["new examples pin b1c2…<br/>this example stays on a59fc690"]

  a -- "step 0: push, one way" --> b
  b -- "step 1: latest hash" --> c
  c --> e
  e -- "no" --> stop
  e -- "yes" --> up
  up -- "step 2" --> w
  b -. "after a prompt edit" .-> edit
  edit -.-> keep
```

- **The repository is the source of truth.** Step 0 pushes one way, as `sync:agents` does for
  ElevenLabs. Do not edit the prompts in LangSmith.
- **An example pins a commit hash, never "latest".** A later prompt edit makes a new commit, and old
  examples keep asking what the lesson really asked.
- **The hash is a content hash.** words-4.0, 4.1, 4.3, 4.4 and 4.5 have the same prompt text, so
  all 5 point to `a59fc690`. words-4.2 (the chunked lesson) has `a1a0f367`.
- **What the check proves.** The pinned prompt, filled in, equals the prompt rebuilt from the
  repository. The lesson gate (section 5) proves the second link: that this rebuilt prompt is the
  prompt the lesson really ran. Together they make step 2 send the lesson's own system message.
- **The fill is the production fill.** `fillSystemPrompt` is the same `replaceAll("{{items_list}}")`
  the token route runs before a lesson. The LangChain loader cannot read the stored prompt (LangSmith
  stores Python class names), so `systemTemplateOf` reads the stored JSON itself and throws on any
  unexpected shape.

## 5. Choosing the examples

A ledger row is one tutor turn, and a turn is not always one LLM request. If a reference is not the
reply to exactly one request, a good candidate scores as bad. So each turn passes 2 gates and a duplicate check. The
numbers are from 2026-12-03.

```mermaid
flowchart TB
  all["35 lessons · 155 turns"]
  L{"Lesson gate: lessonReject<br/>is the rebuilt prompt the one that ran?"}
  Lno["19 lessons rejected · 67 turns<br/>13 lessons · 37 turns: prompt size not recorded<br/>1 lesson · 16 turns: word list changed later<br/>2 lessons · 7 turns: prompt module changed later<br/>3 lessons · 7 turns: no lesson-start turn"]
  T{"Turn gate: turnRequest<br/>was this turn one request,<br/>with a history we can rebuild?"}
  Tno["44 turns rejected<br/>22 history cannot be rebuilt<br/>13 several messages in one turn<br/>5 cut at the output limit<br/>3 text not captured<br/>1 merged start not provable"]
  D{"Duplicate check<br/>same request in a newer lesson?"}
  Dno["7 turns dropped<br/>the older copy of the same request"]
  ok["37 examples from 11 lessons<br/>lesson-start 6 · learner 14 · continue 17"]
  all --> L
  L -- "no" --> Lno
  L -- "yes: 16 lessons · 88 turns" --> T
  T -- "no" --> Tno
  T -- "yes: 44 turns" --> D
  D -- "yes" --> Dno
  D -- "no" --> ok
```

**The lesson gate** (`lessonReject`) checks that the prompt we rebuild today is the prompt the
lesson ran. The word list is today's list, because the list the phone sent is not stored.

- The rebuilt prompt must have the recorded size: 2.45 to 2.75 characters per recorded prompt token.
- Every word of the lesson must appear in the tutor's replies. A missing word means it was added
  after the lesson.

**The turn gate** (`turnRequest`) checks that the turn was one request:

- The learner side is one message: one app message (kickoff, continue, resume) or learner speech
  alone. Several messages in one turn mean the reply was cut, or the turn covers 2 requests.
- Every earlier turn can be replayed exactly: no tool call in the history, and no merged turn that
  cannot be split.
- The reply was captured (more than 0 output tokens), was not cut at the limit (4,096 tokens, or 640
  in a chunked lesson), and ends a sentence.
- A turn with a tool call keeps only the tool call as its reference. Its text is 2 replies joined,
  because the worker asks the model again after the tool runs.

**The duplicate check** keeps the newest copy of the same request. "Same" means the same system
text, messages, tools and output cap, not the same prompt name. So a lesson run twice with the same
words counts once, and so do words-4.3 and words-4.4, which share one prompt text.

## 6. A merged lesson start

In a chunked lesson (words-4.2), the ledger often stores the kickoff and the first "continue" as one
turn, with both replies joined by a space. The transcript stores each reply as its own line. The
example text below is invented.

```mermaid
flowchart TB
  led["Ledger turn 0<br/>userText = KICKOFF + space + CONTINUE<br/>agentText = 'Chunk one about ubiquitous. Chunk two about mitigate.'"]
  tr["Transcript<br/>line 1: 'Chunk one about ubiquitous.'<br/>line 2: 'Chunk two about mitigate.'"]
  q{"agentText = line 1 + space + text<br/>that starts with line 2?"}
  yes["line 1 is the whole first reply<br/>example: messages = KICKOFF,<br/>reference = line 1, source = transcript"]
  no["reject: first reply not provable<br/>e.g. line 1 = 'Chunk one', cut by a barge-in"]
  hist["later turns of this lesson get the history<br/>KICKOFF, line 1, CONTINUE, heard reply 2"]
  led --> q
  tr --> q
  q -- "yes" --> yes
  q -- "no" --> no
  yes --> hist
```

- Without the second line there is no proof, because line 1 could be a reply cut in the middle.
- 2 of the 6 lesson-start examples come from this path. Without it, the chunked lessons would also
  lose all their later turns, because their history would start with an unsplit merged turn.

## 7. Evaluating one example

```mermaid
sequenceDiagram
  participant E as evaluate()
  participant T as target
  participant LS as LangSmith
  participant A as createLlmFor(candidate)
  participant M as candidate model
  participant V as evaluators
  participant J as Opus 5.5 judge

  E->>T: example inputs: prompt ref, items_list, messages, tools, max_tokens
  T->>LS: pullPromptCommit (cached per commit)
  T->>T: system = fillSystemPrompt(template, items_list)<br/>ChatContext = system + messages<br/>tools = real tool definitions (never run)
  T->>A: chat(ChatContext, tools)
  A->>M: the same HTTP request a lesson sends
  M-->>A: stream of text and tool calls
  A-->>T: chunks: first one sets ttft_ms
  T-->>E: outputs: text, tool_calls, ttft_ms, total_ms,<br/>output_tokens, failed_attempts, http_429, error
  E->>V: inputs, outputs, reference
  V->>V: tool_calls_match = same tool names as Sonnet
  V->>V: ttft_ms, total_ms, output_tokens, error, http_429
  alt reference has text and the reply did not fail
    V->>J: system prompt (prompt cache), last 6 messages,<br/>Sonnet's reply, candidate's reply, tools of each
    J-->>V: role, english, level, voice, overall (1 to 5) + note
  else otherwise
    V->>V: no judge call
  end
  V-->>E: scores, stored as LangSmith feedback
```

- **The candidates.** Use `--models a,b` or `EVAL_MODELS`. The default is Claude Sonnet 5.5 (a
  baseline under the same conditions) plus every LLM profile whose secrets are set.
- `<id>:no-tools` sends no tools. Use it for an endpoint that refuses them: LLM-A Gemma answered
  HTTP 400 to `tools`.
- An unknown id is refused. `createLlmFor` would otherwise fall back to Claude, and the scores would
  carry the wrong name.
- **The cold start** is measured once per candidate, before the first request, and stored in the
  experiment metadata. LLM-A Gemma needed 142 seconds on 2026-12-03.
- **Concurrency.** Requests run one at a time; the evaluators run 4 at a time.

## 8. What is stored where

```mermaid
erDiagram
  PROMPT ||--o{ PROMPT_COMMIT : "step 0 adds"
  PROMPT_COMMIT ||--o{ EXAMPLE : "pinned by"
  DATASET ||--|{ EXAMPLE : "holds"
  DATASET ||--o{ EXPERIMENT : "is run as"
  EXPERIMENT ||--|{ RUN : "one per example"
  EXAMPLE ||--o{ RUN : "replayed in"
  RUN ||--|{ FEEDBACK : "scored by"

  PROMPT {
    string name "tutor-words-4-5"
  }
  PROMPT_COMMIT {
    string hash "a59fc690"
    string system_template "with {{items_list}}"
  }
  DATASET {
    string name "tutor-lesson-turns"
  }
  EXAMPLE {
    json inputs "prompt ref, items_list, messages, tools, max_tokens"
    json outputs "Sonnet reply or null, tool_calls"
    string split "lesson-start, learner, continue"
    json metadata "key, version, reference_source, hash"
  }
  EXPERIMENT {
    string name "candidate id + suffix"
    json metadata "cold_start_ms, model, judge"
  }
  RUN {
    json outputs "reply, tool_calls, ttft_ms, total_ms"
  }
  FEEDBACK {
    string key "overall, tool_calls_match, ttft_ms"
    number score "1 to 5 or a number"
  }
```

All of these objects are in LangSmith. This is where each kind of data goes:

```mermaid
flowchart TB
  db[("Supabase · the source<br/>read only, owner_id filter")]
  s1["step 1 on your Mac"]
  local[".local/llm-eval/examples.json<br/>copy on your Mac, gitignored"]
  set["LangSmith dataset · private to the organization<br/>lesson words + Russian translations,<br/>learner turns, Sonnet replies · no owner id"]
  s2["step 2 on your Mac"]
  cand["Candidate model API<br/>gets: system prompt with the words,<br/>conversation, tool definitions"]
  judge["Anthropic API, judge<br/>gets: system prompt, last 6 messages,<br/>Sonnet's reply, candidate's reply"]
  exp["LangSmith experiments<br/>candidate replies, scores, judge notes"]
  git["Git: code and this document only<br/>no learner data"]

  db -- "lessons, turns, transcripts" --> s1
  s1 -- "examples" --> local
  s1 -- "examples" --> set
  set -- "examples" --> s2
  s2 -- "1 request per example" --> cand
  s2 -- "1 judge call per reply" --> judge
  s2 -- "replies + scores" --> exp
```

- A custom endpoint gets the same request as Claude. So a candidate endpoint outside Anthropic
  also receives the lesson words and the learner's turns.
- The results of the first version of this eval are archived in
  `.local/llm-eval/archive-2026-12-03-old-pipeline/`. They hold the only Gemma measurements so far.

**Keeping the dataset in step.** Step 1 makes the dataset equal to what the database gives today:
it adds new examples, replaces changed ones (found by a content hash in `metadata.hash`) and removes
the ones the rules now reject. A second run with no changes does nothing.

## 9. How to run it

Keys:

- **`services/api/.env`:** the Supabase keys and `LANGSMITH_API_KEY`.
- **The worker** (`services/voice-worker/.env` or the shell): `LANGSMITH_API_KEY`, and
  `ANTHROPIC_API_KEY` for Claude candidates and the judge. Each custom profile needs its own keys
  (`llm-profiles.ts`).
- **The owner:** `EVAL_OWNER_ID` (an Auth0 sub) or `--owner`.

| Command | What it does | LLM calls |
|---|---|---|
| `pnpm eval:llm:plan` | rule test, step 1 decisions, step 2 rebuild of every request | none |
| `pnpm eval:llm` | step 1 (dataset mirror), then step 2 (one experiment per candidate) | yes |
| `pnpm prompts:langsmith` / `:plan` | step 0, after a prompt change | none |
| `pnpm --filter @tutor/server llm-eval:check` | the test of the reference rules and the prompt reader | none |
| `pnpm --filter voice-worker llm-eval -- --split lesson-start` | only the lesson starts | yes |
| `pnpm --filter voice-worker llm-eval -- --models custom-gemma-4-12b:no-tools` | one candidate, without tools | yes |
| `pnpm --filter voice-worker llm-eval -- --no-judge` | speed and tool calls only; no judge cost | candidates only |

If step 1 finds that LangSmith has an older prompt than the repository, it stops and asks you to run
step 0 first.

## 10. Points to review

1. **The dataset is small: 37 examples, none with a reference tool call.** Tool-call accuracy cannot
   be measured yet. The real fix is in the worker's `TurnLedger`: one record per LLM request, with
   the generated text always captured. That is outside this card.
2. **The prompt-size check is approximate.** The band catches a changed prompt module or a much
   changed word list, not one swapped word. An exact check needs the token counting API.
3. **The word list is today's list.** The list the phone sent is not stored. Storing it with the
   session would make the lesson gate exact.
4. **A turn after a tool call is dropped**, because the ledger keeps neither the call nor its result.
5. **The judge is not calibrated.** In the first version, Sonnet judged against Sonnet's own lessons
   scored 4.19 of 5. Running the Sonnet baseline twice would show how noisy the judge is.
6. **The judge calls the Anthropic SDK directly**, not LangChain. The rule "LLM access goes through
   LangChain" is written for `packages/server`. The judge lives in the worker because `evaluate()`
   runs there, and LangSmith still records each judge call.
7. **The worker needs `LANGSMITH_API_KEY` for the eval.** The deployed worker does not read it.
8. **One owner.** The data shows the tutor for one learner's level and words only.
9. **The real `evaluate()` path has never run.** The Anthropic credit is empty, and the Gemma profile
   is still on the parent card.

## 11. Checks done

- `pnpm --filter @tutor/server llm-eval:check` passes, and it fails when a rule is broken (tested by
  disabling the output-limit rule).
- `pnpm eval:llm:plan` passes end to end with zero LLM calls: 37 requests are rebuilt from their
  pinned prompts.
- A second run of step 1 changes nothing in LangSmith.
- Typecheck passes in all 7 packages. Lint is clean in `@tutor/shared`, `@tutor/server` and
  `voice-worker`.

Related: `docs/2026-12-02-livekit-own-llm-stt-tts-endpoints.md` (§1 the LLM contract, §7 the Gemma
fit check).

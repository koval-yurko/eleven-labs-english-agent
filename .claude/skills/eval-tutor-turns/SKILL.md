---
name: eval-tutor-turns
description: "INVOKE THIS SKILL to build or refresh the LangSmith dataset tutor-lesson-turns from real LiveKit lessons, or to analyze the experiments that `pnpm eval tutor-turns` ran on it and write the dated comparison report in docs/ (custom LLMs vs Claude Sonnet as the tutor). Not needed to RUN an eval: that is `pnpm eval tutor-turns`, code in packages/eval."
---

# eval-tutor-turns

The dataset `tutor-lesson-turns` holds one LLM request per example, taken from real LiveKit lessons,
with what Claude Sonnet answered as the reference. `pnpm eval tutor-turns` (packages/eval, suite
`tutor-turns`) sends each request to candidate LLMs through the worker's own adapters (`@tutor/llm`)
and scores them. This skill does the 2 jobs around that run: **build the dataset** from the database,
and **analyze the results**. Design: `docs/2026-12-04-llm-eval-design-v2.md`.

## The order of work

1. `pnpm sync:prompts` — the Prompt Hub must hold the current prompt of every version. The build
   pins each example to its version's latest commit and reads the version's facts from its tags.
2. `pnpm --filter @tutor/eval-tutor-turns dataset:plan --owner <Auth0 sub>` — read only, uploads
   nothing. Read the "left out" counts. Then run `dataset` (no `:plan`) to mirror the dataset.
   The owner can also come from `EVAL_OWNER_ID`.
3. `pnpm eval:plan tutor-turns`, then `pnpm eval tutor-turns --models <ids>` — not this skill.
4. `pnpm --filter @tutor/eval-tutor-turns analyze` — then write the report (below).

Run `pnpm --filter @tutor/eval-tutor-turns check` after any change to `src/`.

## What a trustworthy reference is

A `livekit_turn_ledger` row is not always one LLM request. `src/rules.ts` keeps a turn only when it
was one request and its history can be rebuilt exactly. The main reasons a turn is left out:

- the lesson's prompt or word list changed since the lesson (`lessonReject`: prompt size per
  recorded token outside 2.45-2.75 chars, or a lesson word the tutor never said);
- several messages in one turn (the learner spoke into the kickoff; the reply was cut);
- an earlier tool call or merged turn (the history cannot be rebuilt);
- 0 output tokens (text not captured), or cut at the output limit (4096, or 640 for a chunked lesson).

A merged lesson start (kickoff + "continue") is split back only when the transcript proves where the
first reply ends. In 2026-12: 37 examples from 155 turns of 11 lessons, 0 with a reference tool call.
More clean examples need a worker change (one ledger record per LLM request), not looser rules.

## The database rule

The skill reads Supabase with its own client (decision 7 of the design), with the service-role key
from `services/api/.env`. That key passes RLS, so `src/db.ts` enforces ownership: every read goes
through `ownedRows`, which always filters `owner_id` and starts with `select`. No other file may
call the client; `scripts/check.ts` fails if one does. Never add a write.

## Writing the report

`analyze` writes `.local/eval/tutor-lesson-turns/analysis-<date>.md`: per candidate and split, the
judge means (1-5), tool-call match, TTFT p50 / p95, errors, and the worst turns side by side with
Sonnet. The report goes to `docs/<date>-llm-eval-<topic>.md` and holds:

- a table per model: mean judge score, tool-call accuracy, p50 / p95 TTFT, errors and 429s, cold start;
- 3-5 example turns side by side (no more: they are learner text);
- a recommendation, with what the numbers cannot show (37 examples, no tool-call references).

`Judged n/m` below m in the run's summary means judge calls failed: rerun before you report.

## Privacy

- To LangSmith: lesson words with their Russian translations, learner turns, Sonnet's replies,
  candidate replies, scores. No owner id.
- To a candidate endpoint: the same request a lesson sends, words and learner turns included.
- To git: nothing from the lessons. Local copies stay in the gitignored `/.local/`.

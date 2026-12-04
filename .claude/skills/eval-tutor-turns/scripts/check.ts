// Checks of the skill: the rules that decide what the eval treats as the truth (src/rules.ts), and
// the database rule of decision 7 (src/db.ts): every read is select-only and owner-scoped, and no
// other file touches the client. No network, no env.
// Usage: pnpm --filter @tutor/eval-tutor-turns check
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { CONTINUE_MESSAGE, KICKOFF_MESSAGE } from "@tutor/shared/tutor/session";

import { ownedRows, type Db } from "../src/db.ts";
import { buildExamples } from "../src/examples.ts";
import { loadLiveKitLessons } from "../src/fetch.ts";
import type { VersionPrompt } from "../src/prompts.ts";
import { lessonReject, requestKind, turnRequest, type EvalLesson, type EvalTurn } from "../src/rules.ts";

// ── the rules ────────────────────────────────────────────────────────────────────────────────

const PROMPT = "You teach. Items: {{items_list}}. " + "x".repeat(2600);
const ITEMS = "- ubiquitous\n- mitigate";

function turn(seq: number, over: Partial<EvalTurn> = {}): EvalTurn {
  return {
    seq,
    userText: seq === 0 ? KICKOFF_MESSAGE : "What does mitigate mean?",
    agentText: "Hello! Today: ubiquitous and mitigate. Let's begin.",
    agentHeardText: "Hello! Today: ubiquitous and mitigate. Let's begin.",
    toolCalls: [],
    model: "claude-sonnet-5-5",
    llmTtftMs: 900,
    inputTokens: 4,
    cacheReadTokens: 0,
    // ~2.6 chars per token for the first request.
    cacheWriteTokens: seq === 0 ? 1030 : 0,
    outputTokens: 120,
    errors: [],
    ...over,
  };
}

function lesson(turns: EvalTurn[], over: Partial<EvalLesson> = {}): EvalLesson {
  return {
    conversationId: "c1",
    lessonId: "l1",
    startedAt: "2026-11-01T00:00:00Z",
    version: "words-4.5",
    instructions: PROMPT.replaceAll("{{items_list}}", ITEMS),
    itemsList: ITEMS,
    words: ["ubiquitous", "mitigate"],
    autoContinue: false,
    tools: ["add_words_to_collection"],
    turns,
    transcript: [],
    ...over,
  };
}

const ok = (r: ReturnType<typeof turnRequest>) => {
  assert.ok(!("reject" in r), `expected a request, got: ${"reject" in r ? r.reject : ""}`);
  return r as Exclude<typeof r, { reject: string }>;
};
const rejected = (r: ReturnType<typeof turnRequest>, pattern: RegExp) => {
  assert.ok("reject" in r && pattern.test(r.reject), `expected a reject matching ${pattern}, got ${JSON.stringify(r)}`);
};

// A clean lesson start: one request, the reference is the ledger text.
const clean = lesson([turn(0), turn(1)]);
assert.equal(lessonReject(clean), null);
const start = ok(turnRequest(clean, 0));
assert.deepEqual(start.messages, [{ role: "user", content: KICKOFF_MESSAGE }]);
assert.equal(requestKind(start.messages), "lesson-start");
// A learner turn: the history is the kickoff and the heard reply.
const second = ok(turnRequest(clean, 1));
assert.equal(second.messages.length, 3);
assert.equal(requestKind(second.messages), "learner");

// Cut at the output limit, text not captured, errors: rejected.
rejected(turnRequest(lesson([turn(0, { outputTokens: 4096 })]), 0), /output limit/);
rejected(turnRequest(lesson([turn(0, { outputTokens: 0 })]), 0), /not captured/);
rejected(turnRequest(lesson([turn(0, { errors: ["tts:Error"] })]), 0), /errors/);
// The learner spoke during the lesson start: two messages in one turn, the reply was cut.
rejected(turnRequest(lesson([turn(0, { userText: `${KICKOFF_MESSAGE} wait` })]), 0), /several messages/);

// A tool call: only the call is a reference, and later turns lose their history.
const withTool = lesson([turn(0), turn(1, { toolCalls: ["add_words_to_collection"] }), turn(2)]);
assert.equal(ok(turnRequest(withTool, 1)).reference.output, null);
rejected(turnRequest(withTool, 2), /history/);

// A chunked lesson start merged with a continue, provable from the transcript.
const merged = (transcript: EvalLesson["transcript"]) =>
  lesson(
    [
      turn(0, {
        userText: `${KICKOFF_MESSAGE} ${CONTINUE_MESSAGE}`,
        agentText: "Chunk one about ubiquitous. Chunk two about mitigate.",
        agentHeardText: "Chunk two about mitigate.",
      }),
      turn(1, { userText: CONTINUE_MESSAGE, outputTokens: 200 }),
    ],
    { autoContinue: true, transcript },
  );
const provable = merged([
  { role: "agent", text: "Chunk one about ubiquitous." },
  { role: "agent", text: "Chunk two about mitigate." },
]);
assert.equal(lessonReject(provable), null);
const first = ok(turnRequest(provable, 0));
assert.equal(first.reference.output?.content, "Chunk one about ubiquitous.");
assert.equal(first.source, "transcript");
// The next request's history is the split start: kickoff, chunk 1, continue, chunk 2 heard.
const next = ok(turnRequest(provable, 1));
assert.deepEqual(
  next.messages.map((m) => m.content),
  [KICKOFF_MESSAGE, "Chunk one about ubiquitous.", CONTINUE_MESSAGE, "Chunk two about mitigate.", CONTINUE_MESSAGE],
);
assert.equal(requestKind(next.messages), "continue");
// No second transcript line: the first line may be a cut piece, so not provable.
rejected(turnRequest(merged([{ role: "agent", text: "Chunk one about ubiquitous." }]), 0), /not provable/);
// A first reply cut by a barge-in ("Chunk one" heard, the rest not): the ledger text does not
// continue with the second reply there, so it is not provable.
rejected(turnRequest(merged([{ role: "agent", text: "Chunk one" }, { role: "agent", text: "Chunk two about mitigate." }]), 0), /not provable/);

// Lesson-level: a prompt of another size, or a word the lesson never named.
assert.match(lessonReject(lesson([turn(0, { cacheWriteTokens: 600 })])) ?? "", /prompt changed/);
assert.match(lessonReject(lesson([turn(0)], { words: ["ubiquitous", "mitigate", "serendipity"] })) ?? "", /word list changed/);

// ── the database rule (decision 7) ───────────────────────────────────────────────────────────

/** A fake Supabase client: records every call of every query, and answers each table with canned rows. */
function fakeDb(answers: Record<string, unknown>) {
  const queries: { table: string; calls: [string, unknown[]][] }[] = [];
  const db = {
    from(table: string) {
      const query = { table, calls: [] as [string, unknown[]][] };
      queries.push(query);
      const builder: Record<string, unknown> = new Proxy(
        {},
        {
          get(_t, method: string) {
            if (method === "then") return (resolve: (v: unknown) => void) => resolve({ data: answers[table] ?? [], error: null });
            return (...args: unknown[]) => {
              query.calls.push([method, args]);
              return builder;
            };
          },
        },
      );
      return builder;
    },
  } as unknown as Db;
  return { db, queries };
}

const OWNER = "auth0|learner-1";
const prompt: VersionPrompt = { version: "words-4.5", ref: "tutor-words-4-5:a59fc690", template: PROMPT, liveKit: true, autoContinue: false };
const { db, queries } = fakeDb({
  livekit_turn_ledger: [{ conversation_id: "c1", created_at: "2026-11-01T00:00:00Z", record: turn(0) }],
  lesson_sessions: [{ conversation_id: "c1", lesson_id: "l1", agent_version: "words-4.5", transcript: [] }],
  lessons: { id: "l1", lesson_items: [{ position: 0, words: { text: "ubiquitous", details: null } }, { position: 1, words: { text: "mitigate", details: null } }] },
});
const loaded = await loadLiveKitLessons(db, OWNER, async () => prompt);
assert.equal(loaded.lessons.length, 1);
assert.equal(loaded.lessons[0]!.itemsList, "1. ubiquitous\n2. mitigate");
assert.ok(queries.length >= 4, "ledger, sessions, lesson, turns");
for (const q of queries) {
  const [first, second] = q.calls;
  assert.equal(first?.[0], "select", `${q.table}: a read starts with select`);
  assert.deepEqual(second, ["eq", ["owner_id", OWNER]], `${q.table}: every read filters owner_id`);
  for (const [method] of q.calls) assert.ok(!["insert", "update", "upsert", "delete", "rpc"].includes(method), `${q.table}: no write (${method})`);
}
assert.throws(() => ownedRows(db, "lessons", " ", "id"), /no owner/);

// Only src/db.ts reaches the client. Without `from()` no code can write: `ownedRows` hands out a builder after `select`.
const root = fileURLToPath(new URL("../", import.meta.url));
for (const dir of ["src", "scripts"]) {
  for (const file of readdirSync(root + dir).filter((f) => f.endsWith(".ts"))) {
    if (`${dir}/${file}` === "src/db.ts" || `${dir}/${file}` === "scripts/check.ts") continue;
    const text = readFileSync(`${root}${dir}/${file}`, "utf8");
    assert.ok(!/createClient|\.from\(/.test(text), `${dir}/${file} must read the database only through ownedRows`);
  }
}

// The examples of a clean lesson match the suite's schema and split.
const built = buildExamples([{ ...clean, prompt }]);
assert.deepEqual(built.examples.map((e) => e.split), ["lesson-start", "learner"]);
assert.equal(built.examples[0]!.inputs.prompt, "tutor-words-4-5:a59fc690");

console.log("✓ eval-tutor-turns checks passed");

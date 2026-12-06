// Build the LangSmith dataset `tutor-lesson-turns` from real LiveKit lessons. See ../SKILL.md.
//
// Reads one learner's lessons (read only, owner-scoped: src/db.ts), keeps the turns that are
// trustworthy references (src/rules.ts), and mirrors the dataset to exactly those examples. Each
// example pins the latest Prompt Hub commit of its version, so run `pnpm sync:prompts` first.
// A copy stays in .local/eval/tutor-lesson-turns/examples.json (gitignored). Makes no LLM call.
//
// Usage: pnpm --filter @tutor/eval-tutor-turns dataset [--owner <sub>] [--dry-run]
//   --owner defaults to EVAL_OWNER_ID. --dry-run (`dataset:plan`) prints the decisions, uploads nothing.
import { LOCAL_DIR } from "../src/env.ts";

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mirrorDataset } from "@tutor/eval/core/dataset";
import { DATASET, TutorInputs, TutorReference } from "@tutor/eval/suites/tutor-turns/schema";
import { Client } from "langsmith";

import { supabaseFromEnv } from "../src/db.ts";
import { buildExamples } from "../src/examples.ts";
import { loadLiveKitLessons } from "../src/fetch.ts";
import { versionPrompts } from "../src/prompts.ts";
import { lessonReject } from "../src/rules.ts";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const owner = (args.includes("--owner") ? args[args.indexOf("--owner") + 1] : undefined) ?? process.env.EVAL_OWNER_ID?.trim();
if (!owner) {
  console.error("✗ No owner: pass --owner <Auth0 sub> or set EVAL_OWNER_ID. Every query is owner-scoped.");
  process.exit(1);
}
if (!process.env.LANGSMITH_API_KEY) {
  console.error("✗ LANGSMITH_API_KEY is not set (services/api/.env).");
  process.exit(1);
}

const dataset = DATASET;
console.log(`▶ eval-tutor-turns dataset${dryRun ? "  (dry run)" : ""}  owner=${owner}  dataset=${dataset}`);
const client = new Client();
const { lessons, skipped } = await loadLiveKitLessons(supabaseFromEnv(), owner, versionPrompts(client));
for (const lesson of lessons) {
  const rejected = lessonReject(lesson);
  console.log(`  ${rejected ? "✗" : "✓"} ${lesson.conversationId.slice(0, 8)} ${lesson.version.padEnd(9)} ${lesson.startedAt.slice(0, 10)} ${rejected ?? `${lesson.turns.length} turns`}`);
}
for (const s of skipped) console.log(`  ✗ ${s}`);

const { examples, reasons } = buildExamples(lessons);
// Every example must be runnable by the suite before anything is written.
const invalid = examples.filter((e) => !TutorInputs.safeParse(e.inputs).success || !TutorReference.safeParse(e.outputs).success);
if (invalid.length) {
  console.error(`✗ ${invalid.length} examples do not match the tutor-turns schema (first: ${invalid[0]!.metadata.key}).`);
  process.exit(1);
}

const splits = new Map<string, number>();
for (const e of examples) splits.set(String(e.split), (splits.get(String(e.split)) ?? 0) + 1);
const allTurns = lessons.reduce((n, l) => n + l.turns.length, 0);
console.log(`\n  ${examples.length} examples from ${allTurns} turns: ${[...splits].map(([k, n]) => `${k} ${n}`).join(", ")}`);
console.log(`  from ${new Set(examples.map((e) => e.metadata.conversation_id)).size} lessons; with a reference tool call ${examples.filter((e) => e.outputs.tool_calls.length).length}`);
console.log(`  left out:\n${[...reasons].sort((a, b) => b[1] - a[1]).map(([r, n]) => `    ${String(n).padStart(3)}  ${r}`).join("\n")}`);

mkdirSync(LOCAL_DIR, { recursive: true });
writeFileSync(join(LOCAL_DIR, "examples.json"), JSON.stringify(examples, null, 2));
console.log(`  local copy: ${join(LOCAL_DIR, "examples.json")}`);
if (dryRun) {
  console.log("\nDry run: nothing uploaded.");
  process.exit(0);
}

const result = await mirrorDataset(
  client,
  dataset,
  "Tutor requests from real LiveKit lessons, one LLM request each. Input: a pinned tutor prompt " +
    "(inputs.prompt), its items_list, the conversation and the tools; reference: what Claude Sonnet " +
    "answered (output is null when a tool call joined two replies). Splits: lesson-start, learner, " +
    "continue, resume. Built by the skill .claude/skills/eval-tutor-turns/; run by pnpm eval tutor-turns.",
  examples,
);
console.log(`\n✓ ${dataset}: ${result.added} added, ${result.replaced} replaced, ${result.removed} removed, ${result.unchanged} unchanged (${result.id})`);

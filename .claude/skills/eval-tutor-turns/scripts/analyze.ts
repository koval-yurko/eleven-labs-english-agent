// Analyze the experiments `pnpm eval tutor-turns` stored in LangSmith. See ../SKILL.md.
//
// For each candidate's latest experiment (or the ones named): scores per split, and the turns where
// the candidate did worst, side by side with Sonnet's reference. The result holds learner text, so
// it goes to .local/eval/tutor-lesson-turns/analysis-<date>.md (gitignored), never to git; the dated
// report in docs/ quotes at most 3-5 turns from it. Reads LangSmith only; makes no LLM call.
//
// Usage: pnpm --filter @tutor/eval-tutor-turns analyze [--experiments a,b] [--worst 5]
import { LOCAL_DIR } from "../src/env.ts";

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mean, percentile, show } from "@tutor/eval/core/summary";
import { DATASET, type TutorInputs, type TutorReference } from "@tutor/eval/suites/tutor-turns/schema";
import { Client } from "langsmith";

const args = process.argv.slice(2);
const valueOf = (name: string) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const named = valueOf("experiments")?.split(",").map((s) => s.trim()).filter(Boolean);
const worstN = Number(valueOf("worst") ?? 5);
if (!process.env.LANGSMITH_API_KEY) {
  console.error("✗ LANGSMITH_API_KEY is not set (services/api/.env).");
  process.exit(1);
}
const client = new Client();

// The experiments: named ones, or the newest per candidate.
const experiments: { id: string; name: string; candidate: string; started: string }[] = [];
for await (const p of client.listProjects({ referenceDatasetName: DATASET })) {
  const candidate = String((p.extra?.metadata as Record<string, unknown> | undefined)?.candidate ?? p.name);
  if (p.name) experiments.push({ id: p.id, name: p.name, candidate, started: String(p.start_time) });
}
const chosen = named
  ? experiments.filter((e) => named.includes(e.name))
  : [...new Map(experiments.sort((a, b) => a.started.localeCompare(b.started)).map((e) => [e.candidate, e])).values()];
if (!chosen.length) {
  console.error(`✗ No experiments on ${DATASET}${named ? ` named ${named.join(", ")}` : ""}. Run pnpm eval tutor-turns first.`);
  process.exit(1);
}

const examples = new Map<string, { inputs: TutorInputs; outputs: TutorReference; split: string }>();
for await (const ex of client.listExamples({ datasetName: DATASET })) {
  const split = (ex.metadata as Record<string, unknown> | undefined)?.dataset_split;
  examples.set(ex.id, { inputs: ex.inputs as TutorInputs, outputs: ex.outputs as TutorReference, split: Array.isArray(split) ? String(split[0]) : String(split ?? "?") });
}

interface Row {
  split: string;
  learner: string;
  reference: string;
  candidate: string;
  scores: Map<string, number>;
  note: string;
}
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

const out: string[] = [`# ${DATASET}: analysis ${new Date().toISOString().slice(0, 10)}`, "", "Local only: holds learner text. Quote at most 3-5 turns in docs/.", ""];
for (const exp of chosen) {
  const runs: { id: string; outputs?: unknown; reference_example_id?: string | null }[] = [];
  // runs.query replaces listRuns (POST /runs/query stops on 2027-01-31). Without min_start_time it
  // only looks back 1 day, so it starts at the experiment's own start.
  for await (const run of client.runs.query({
    project_ids: [exp.id],
    is_root: true,
    min_start_time: new Date(Date.parse(exp.started) - 60_000).toISOString(),
    selects: ["ID", "OUTPUTS", "REFERENCE_EXAMPLE_ID"],
  }))
    if (run.id) runs.push({ id: run.id, outputs: run.outputs, reference_example_id: run.reference_example_id });
  if (!runs.length) {
    // An empty run filter would make listFeedback page through every feedback in the workspace.
    out.push(`## ${exp.candidate}`, "", `Experiment \`${exp.name}\` has no runs (stopped before the first example).`, "");
    continue;
  }
  const feedback = new Map<string, Map<string, { score: number; comment?: string }>>();
  for await (const f of client.listFeedback({ runIds: runs.map((r) => r.id) })) {
    if (typeof f.score !== "number" || !f.run_id) continue;
    if (!feedback.has(f.run_id)) feedback.set(f.run_id, new Map());
    feedback.get(f.run_id)!.set(f.key, { score: f.score, comment: f.comment ?? undefined });
  }
  const rows: Row[] = runs.flatMap((run) => {
    const ex = run.reference_example_id ? examples.get(run.reference_example_id) : undefined;
    if (!ex) return [];
    const fb = feedback.get(run.id) ?? new Map();
    const output = run.outputs as { output?: { content?: string }; tool_calls?: string[]; error?: string | null } | undefined;
    const tools = (names: string[] | undefined) => (names?.length ? ` [tools: ${names.join(", ")}]` : "");
    return [
      {
        split: ex.split,
        learner: ex.inputs.messages.at(-1)?.content ?? "",
        reference: (ex.outputs.output?.content ?? "(no reference text)") + tools(ex.outputs.tool_calls),
        candidate: output?.error ? `ERROR: ${output.error}` : (output?.output?.content || "(no text)") + tools(output?.tool_calls),
        scores: new Map([...fb].map(([k, v]) => [k, v.score])),
        note: fb.get("overall")?.comment ?? "",
      },
    ];
  });

  out.push(`## ${exp.candidate}`, "", `Experiment \`${exp.name}\`, ${rows.length} runs.`, "");
  out.push("| Split | Runs | Overall | Role | English | Level | Voice | Tool calls match | TTFT p50 / p95 ms | Errors |", "|---|---|---|---|---|---|---|---|---|---|");
  for (const split of ["all", ...new Set(rows.map((r) => r.split))]) {
    const part = split === "all" ? rows : rows.filter((r) => r.split === split);
    const s = (k: string) => part.flatMap((r) => (r.scores.has(k) ? [r.scores.get(k)!] : []));
    const match = mean(s("tool_calls_match"));
    out.push(
      `| ${split} | ${part.length} | ${["overall", "role", "english", "level", "voice"].map((k) => show(mean(s(k)))).join(" | ")} | ` +
        `${match === undefined ? "–" : `${Math.round(match * 100)}%`} | ${show(percentile(s("ttft_ms"), 0.5))} / ${show(percentile(s("ttft_ms"), 0.95))} | ${s("error").filter((e) => e > 0).length} |`,
    );
  }
  const worst = rows.filter((r) => r.scores.has("overall")).sort((a, b) => a.scores.get("overall")! - b.scores.get("overall")!).slice(0, worstN);
  out.push("", `### Worst ${worst.length} turns by the judge`, "");
  for (const r of worst) {
    out.push(
      `- **overall ${r.scores.get("overall")}** (${r.split}): ${oneLine(r.note)}`,
      `  - Learner: ${oneLine(r.learner)}`,
      `  - Sonnet: ${oneLine(r.reference)}`,
      `  - ${exp.candidate}: ${oneLine(r.candidate)}`,
    );
  }
  out.push("");
}

mkdirSync(LOCAL_DIR, { recursive: true });
const file = join(LOCAL_DIR, `analysis-${new Date().toISOString().slice(0, 10)}.md`);
writeFileSync(file, out.join("\n"));
console.log(`✓ ${chosen.length} experiments analyzed: ${chosen.map((e) => e.name).join(", ")}\n  ${file}`);

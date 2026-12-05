import type { Client } from "langsmith";
import { evaluate } from "langsmith/evaluation";
import type { Example } from "langsmith/schemas";
import type { z } from "zod";

import { hasJudgeEnv, type Evaluator, type Judge, type TimedOutput } from "./evaluators.ts";
import { judgeIncomplete, summaryTable, type CandidateResult } from "./summary.ts";

/**
 * A suite: one dataset and how to evaluate a candidate on it. The core runs any suite; a suite
 * lives in src/suites/<name>/ and is the only place that knows its data and its target.
 */
export interface Suite {
  /** The CLI name: `pnpm eval <name>`. */
  name: string;
  /** The LangSmith dataset. A dataset skill builds it; a run only reads it. */
  dataset: string;
  /** The shape of one example. Checked on every example before anything runs. */
  inputs: z.ZodType;
  reference: z.ZodType;
  /** Candidates when none are named. */
  defaultCandidates(): string[];
  /** Why a candidate cannot run (missing secrets, unknown id); empty when it can. */
  missing(candidate: string): string[];
  /** One line about a candidate, for the plan. */
  describe(candidate: string): string;
  /** The dry run's own work, with no LLM call (for example, rebuild every request). One line back. */
  plan(examples: Example[], client: Client): Promise<string>;
  /** One example → one candidate answer, with its timing. */
  target(candidate: string, client: Client): (inputs: Record<string, unknown>) => Promise<TimedOutput>;
  /** The evaluators; `judge` is the LLM judge, when on. */
  evaluators(client: Client, judgeOn: boolean): { evaluators: Evaluator[]; judge?: Judge };
  /** Wakes an endpoint that scales to 0, timed apart from the requests. */
  coldStart?(candidate: string): Promise<number | null>;
  metadata?(candidate: string): Record<string, unknown>;
}

export interface RunOptions {
  candidates?: string[];
  split?: string;
  judge: boolean;
  dryRun: boolean;
}

/** Reads the dataset, checks every example, then runs one LangSmith experiment per candidate. Returns the exit code. */
export async function runSuite(suite: Suite, client: Client, opts: RunOptions): Promise<number> {
  const examples: Example[] = [];
  for await (const ex of client.listExamples({ datasetName: suite.dataset, ...(opts.split ? { splits: [opts.split] } : {}) })) examples.push(ex);
  const bad = examples.filter((e) => !suite.inputs.safeParse(e.inputs).success || !suite.reference.safeParse(e.outputs).success);
  const candidates = opts.candidates?.length ? opts.candidates : suite.defaultCandidates();

  console.log(`▶ eval ${suite.name}${opts.dryRun ? "  (dry run)" : ""}  ${suite.dataset}${opts.split ? ` [${opts.split}]` : ""}: ${examples.length} examples`);
  if (bad.length) {
    console.error(`✗ ${bad.length} examples do not match the suite's schema (first: ${bad[0]!.id}). Rebuild the dataset with its skill.`);
    return 1;
  }
  for (const id of candidates) {
    const missing = suite.missing(id);
    console.log(`  ${id.padEnd(28)} ${suite.describe(id)}${missing.length ? `  ✗ needs ${missing.join(", ")}` : ""}`);
  }
  console.log(`  ${await suite.plan(examples, client)}`);
  if (opts.dryRun) {
    console.log("\nDry run: no LLM call made.");
    return 0;
  }

  const runnable = candidates.filter((id) => suite.missing(id).length === 0);
  if (!examples.length || !runnable.length) {
    console.error(examples.length ? "✗ No candidate can run." : `✗ ${suite.dataset} has no examples: build it with its skill first.`);
    return 1;
  }
  if (opts.judge && !hasJudgeEnv()) {
    console.error("✗ The judge needs CLAUDE_OCP_URL + CLAUDE_OCP_KEY or ANTHROPIC_API_KEY (or pass --no-judge).");
    return 1;
  }

  const results: CandidateResult[] = [];
  for (const id of runnable) {
    const coldStartMs = suite.coldStart ? await suite.coldStart(id) : null;
    console.log(`\n${id}${coldStartMs === null ? "" : `: wake-up ${coldStartMs} ms`}`);
    const { evaluators, judge } = suite.evaluators(client, opts.judge);
    const target = suite.target(id, client);
    const run = await evaluate((inputs: Record<string, unknown>) => target(inputs), {
      data: examples,
      evaluators,
      experimentPrefix: id.replace(/[^a-zA-Z0-9-]+/g, "-"),
      description: `${id} on ${suite.dataset}${opts.split ? ` [${opts.split}]` : ""} (suite ${suite.name}).`,
      metadata: { suite: suite.name, candidate: id, cold_start_ms: coldStartMs, ...suite.metadata?.(id) },
      client,
      // One request at a time, as in a lesson, so the times are not skewed by our own load.
      targetConcurrency: 1,
      evaluationConcurrency: 4,
    });
    const scores = new Map<string, number[]>();
    for (const row of run.results) {
      for (const e of row.evaluationResults.results) {
        if (typeof e.score === "number") scores.set(e.key, [...(scores.get(e.key) ?? []), e.score]);
      }
    }
    results.push({ candidate: id, experiment: run.experimentName, examples: run.results.length, scores, judge: judge?.stats, coldStartMs });
  }

  console.log(`\n${summaryTable(results)}`);
  console.log("\nJudge scores are 1-5 means; compare the experiments side by side in LangSmith (dataset → Experiments).");
  if (judgeIncomplete(results)) {
    console.error("\n✗ Some judge calls failed: the judge columns are partial. See the evaluator errors in LangSmith and run again.");
    return 1;
  }
  return 0;
}

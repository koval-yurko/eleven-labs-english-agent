/** One candidate's results, flattened from LangSmith's `evaluate()` rows. */
export interface CandidateResult {
  candidate: string;
  experiment: string;
  examples: number;
  /** Feedback key → every numeric score it got. */
  scores: Map<string, number[]>;
  judge?: { expected: number; judged: number };
  coldStartMs?: number | null;
}

/** Nearest-rank percentile. */
export function percentile(values: number[], p: number): number | undefined {
  const v = [...values].sort((a, b) => a - b);
  return v.length ? v[Math.max(0, Math.ceil(p * v.length) - 1)] : undefined;
}

export function mean(values: number[]): number | undefined {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : undefined;
}

/** Counted, not averaged. */
const COUNTS = new Set(["error", "http_429"]);
export const show = (n: number | undefined, digits = 2) => (n === undefined ? "–" : Number.isInteger(n) ? String(n) : n.toFixed(digits));

/**
 * A Markdown table, one row per candidate: counts for `error` and `http_429`, p50 / p95 for every
 * `*_ms` key, the mean of every other key (`*_match` as a percentage). Columns come from the scores,
 * so any suite gets a table without the core knowing its keys.
 */
export function summaryTable(rows: CandidateResult[]): string {
  const keys = [...new Set(rows.flatMap((r) => [...r.scores.keys()]))].filter((k) => !COUNTS.has(k)).sort();
  const timed = keys.filter((k) => k.endsWith("_ms"));
  const averaged = keys.filter((k) => !k.endsWith("_ms"));
  const head = ["Candidate", "Examples", "Errors", "429s", "Judged", ...averaged, ...timed.map((k) => `${k} p50 / p95`), "Cold start ms", "Experiment"];
  const lines = [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`];
  for (const r of rows) {
    const s = (k: string) => r.scores.get(k) ?? [];
    const sum = (k: string) => s(k).reduce((a, b) => a + b, 0);
    lines.push(
      `| ${[
        r.candidate,
        r.examples,
        sum("error"),
        sum("http_429"),
        r.judge ? `${r.judge.judged}/${r.judge.expected}` : "off",
        ...averaged.map((k) => {
          const m = mean(s(k));
          return k.endsWith("_match") && m !== undefined ? `${Math.round(m * 100)}%` : show(m);
        }),
        ...timed.map((k) => `${show(percentile(s(k), 0.5))} / ${show(percentile(s(k), 0.95))}`),
        show(r.coldStartMs ?? undefined),
        r.experiment,
      ].join(" | ")} |`,
    );
  }
  return lines.join("\n");
}

/** True when a judge was on and did not score every example it should have. */
export function judgeIncomplete(rows: CandidateResult[]): boolean {
  return rows.some((r) => r.judge !== undefined && r.judge.judged < r.judge.expected);
}

// Run an eval suite: one LangSmith experiment per candidate, on a dataset a skill built.
// docs/2026-12-04-llm-eval-design-v2.md §6. Needs no skill and no database: a run reads only LangSmith.
//
// Usage: pnpm eval <suite> [--models a,b] [--split <split>] [--no-judge] [--dry-run]
//   pnpm eval:plan <suite>   checks every example and rebuilds every request; no LLM call.
//   --models defaults to EVAL_MODELS, then to the suite's default candidates.
// Keys: LANGSMITH_API_KEY; the judge's CLAUDE_OCP_URL + CLAUDE_OCP_KEY (or ANTHROPIC_API_KEY); the candidates' own keys.
// Read from the shell, then packages/eval/.env (CLAUDE_OCP_URL / CLAUDE_OCP_KEY for the judge),
// then services/voice-worker/.env (model keys), then services/api/.env.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

for (const dir of ["../", "../../../services/voice-worker/", "../../../services/api/"]) {
  const file = fileURLToPath(new URL(`${dir}.env`, import.meta.url));
  // Never overrides a variable already set: the shell wins, then the first file.
  if (existsSync(file)) process.loadEnvFile(file);
}

// Imported after the env: the LLM profiles read their endpoints when they load.
const { Client } = await import("langsmith");
const { runSuite } = await import("./core/run.ts");
const { SUITES } = await import("./suites/index.ts");

const args = process.argv.slice(2);
const valueOf = (name: string) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const takesValue = new Set(["--models", "--split"]);
const suiteName = args.find((a, i) => !a.startsWith("--") && !takesValue.has(args[i - 1] ?? ""));
const suite = SUITES.find((s) => s.name === suiteName);
if (!suite) {
  console.error(`Usage: pnpm eval <suite> [--models a,b] [--split s] [--no-judge] [--dry-run]\nSuites: ${SUITES.map((s) => s.name).join(", ")}`);
  process.exit(1);
}
if (!process.env.LANGSMITH_API_KEY) {
  console.error("✗ LANGSMITH_API_KEY is not set (services/api/.env or the shell).");
  process.exit(1);
}
const models = valueOf("models") ?? process.env.EVAL_MODELS;
const code = await runSuite(suite, new Client(), {
  candidates: models?.split(",").map((s) => s.trim()).filter(Boolean),
  split: valueOf("split"),
  judge: !args.includes("--no-judge"),
  dryRun: args.includes("--dry-run"),
});
// The LiveKit runtime can keep the process alive.
process.exit(code);

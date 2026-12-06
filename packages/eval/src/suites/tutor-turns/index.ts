import { DEFAULT_MODEL } from "@tutor/llm/claude-llm";
import { LLM_PROFILES, resolveLlmProfile } from "@tutor/llm/llm-profiles";
import type { Client } from "langsmith";

import { latency, llmJudge, sameSet } from "../../core/evaluators.ts";
import { fill, pinnedPrompts } from "../../core/prompts.ts";
import type { Suite } from "../../core/run.ts";
import { JUDGE_KEYS, JUDGE_MODEL, JUDGE_SYSTEM, judgeRequest } from "./rubric.ts";
import { DATASET, TutorInputs, TutorReference } from "./schema.ts";
import { coldStartMs, missingFor, ocpModelOf, profileOf, tutorTarget } from "./target.ts";

/**
 * `tutor-turns`: candidate LLMs against Claude Sonnet on real LiveKit lesson requests (dataset
 * `tutor-lesson-turns`, built by the skill .claude/skills/eval-tutor-turns/).
 *
 * Scores per example: `tool_calls_match`, `ttft_ms`, `total_ms`, `output_tokens`, `error`,
 * `http_429`, and the judge's 1-5 `role`, `english`, `level`, `voice`, `overall` against Sonnet's
 * reply (skipped where that reply is not one request's text).
 * Default candidates: Claude Sonnet (the same-conditions baseline) and every LLM profile whose
 * secrets are set.
 */

/** Each client's pinned prompts, so the target and the judge read a commit once. */
const promptsOf = new WeakMap<Client, ReturnType<typeof pinnedPrompts>>();
function systemPromptFor(client: Client) {
  if (!promptsOf.has(client)) promptsOf.set(client, pinnedPrompts(client));
  const prompts = promptsOf.get(client)!;
  return async (inputs: TutorInputs) => fill(await prompts.template(inputs.prompt), { items_list: inputs.items_list });
}

export const tutorTurns: Suite = {
  name: "tutor-turns",
  dataset: DATASET,
  inputs: TutorInputs,
  reference: TutorReference,
  defaultCandidates: () => [DEFAULT_MODEL, ...Object.keys(LLM_PROFILES).filter((id) => missingFor(id).length === 0)],
  missing: missingFor,
  describe: (id) => (ocpModelOf(id) ? `Claude ${ocpModelOf(id)} via the OCP proxy (quality only)` : resolveLlmProfile(profileOf(id)).profile.label),
  async plan(examples, client) {
    // Rebuild every request from its pinned prompt, with no LLM call: proves the dataset runs here.
    const systemPrompt = systemPromptFor(client);
    await Promise.all(examples.map((e) => systemPrompt(e.inputs as TutorInputs)));
    const judgeable = examples.filter((e) => (e.outputs as TutorReference).output).length;
    return `rebuilt ${examples.length} requests from ${promptsOf.get(client)!.size} prompt commits; ${judgeable} have a reference text to judge`;
  },
  target: (id, client) => tutorTarget(id, systemPromptFor(client)),
  evaluators(client, judgeOn) {
    const base = [sameSet("tool_calls"), latency()];
    if (!judgeOn) return { evaluators: base };
    const systemPrompt = systemPromptFor(client);
    const judge = llmJudge({ model: JUDGE_MODEL, system: JUDGE_SYSTEM, keys: JUDGE_KEYS, build: (args) => judgeRequest(args, systemPrompt) });
    return { evaluators: [...base, judge.evaluator], judge };
  },
  coldStart: coldStartMs,
  metadata: (id) => ({ profile: profileOf(id), tools: !id.endsWith(":no-tools"), judge: JUDGE_MODEL }),
};

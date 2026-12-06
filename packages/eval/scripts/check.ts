// Asserts on the eval core and the tutor-turns suite. No network, no LLM call.
// Usage: pnpm eval:check
import assert from "node:assert/strict";

process.env.ANTHROPIC_API_KEY ??= "check-only";

const { llm } = await import("@livekit/agents");
const { createLlmFor } = await import("@tutor/llm/llm-profiles");
const { latency, llmJudge, ocpAsk, ocpEnv, sameSet } = await import("../src/core/evaluators.ts");
const { fill, systemTemplateOf } = await import("../src/core/prompts.ts");
const { judgeIncomplete, percentile, summaryTable } = await import("../src/core/summary.ts");
const { TutorInputs, TutorReference } = await import("../src/suites/tutor-turns/schema.ts");
const { missingFor, ocpModelOf, profileOf } = await import("../src/suites/tutor-turns/target.ts");
const { SUITES } = await import("../src/suites/index.ts");
const { mirrorDataset } = await import("../src/core/dataset.ts");

// One LiveKit instance: @tutor/llm and this package link the worker's copy. Two copies would break
// `instanceof` checks in the worker and load the native library twice.
assert.ok(createLlmFor("claude-sonnet-4-5", {}) instanceof llm.LLM, "@tutor/llm and @tutor/eval must share one @livekit/agents");

// The prompt reader accepts the manifest LangSmith returns (Python class ids) and nothing else.
const PROMPT = "You teach. Items: {{items_list}}. Again: {{ items_list }}. Keep {{other}}.";
const manifest = {
  kwargs: {
    messages: [
      { id: ["langchain", "prompts", "chat", "SystemMessagePromptTemplate"], kwargs: { prompt: { kwargs: { template: PROMPT, template_format: "mustache" } } } },
      { id: ["langchain_core", "prompts", "chat", "MessagesPlaceholder"], kwargs: { variable_name: "messages" } },
    ],
  },
};
assert.equal(fill(systemTemplateOf(manifest), { items_list: "- a\n- b" }), "You teach. Items: - a\n- b. Again: - a\n- b. Keep {{other}}.");
assert.throws(() => systemTemplateOf({ kwargs: { messages: [manifest.kwargs.messages[0]] } }));

// Evaluators.
const timed = { ttft_ms: 300, total_ms: 900, output_tokens: 40, failed_attempts: 0, http_429: 1, error: null };
const match = sameSet("tool_calls");
assert.deepEqual(match({ inputs: {}, outputs: { tool_calls: ["b", "a"] }, referenceOutputs: { tool_calls: ["a", "b"] } }), { key: "tool_calls_match", score: 1 });
assert.equal((match({ inputs: {}, outputs: { tool_calls: [], error: "x" }, referenceOutputs: { tool_calls: [] } }) as { score: number }).score, 0);
const perf = latency()({ inputs: {}, outputs: timed }).results;
assert.deepEqual(perf.map((r) => [r.key, r.score]), [["ttft_ms", 300], ["total_ms", 900], ["output_tokens", 40], ["error", 0], ["http_429", 1]]);
assert.ok(!latency()({ inputs: {}, outputs: { ...timed, ttft_ms: null } }).results.some((r) => r.key === "ttft_ms"));

// Summary.
assert.equal(percentile([5, 1, 3, 2, 4], 0.5), 3);
assert.equal(percentile([5, 1, 3, 2, 4], 0.95), 5);
const row = { candidate: "m", experiment: "e", examples: 2, scores: new Map([["overall", [4, 5]], ["tool_calls_match", [1, 0]], ["ttft_ms", [100, 300]], ["error", [0, 1]]]), judge: { expected: 2, judged: 1 } };
const table = summaryTable([row]);
assert.match(table, /\| m \| 2 \| 1 \| 0 \| 1\/2 \| 4\.50 \| 50% \| 100 \/ 300 \|/);
assert.equal(judgeIncomplete([row]), true);
assert.equal(judgeIncomplete([{ ...row, judge: { expected: 2, judged: 2 } }]), false);

// The suite's schema: what a skill must build.
const inputs = { prompt: "tutor-words-4-5:a59fc690", items_list: "- a", messages: [{ role: "user", content: "Hi" }], tools: ["add_words_to_collection"] };
assert.ok(TutorInputs.safeParse(inputs).success);
assert.ok(!TutorInputs.safeParse({ ...inputs, prompt: "tutor-words-4-5" }).success, "an unpinned prompt is refused");
assert.ok(!TutorInputs.safeParse({ ...inputs, tools: ["delete_everything"] }).success, "an unknown tool is refused");
assert.ok(TutorReference.safeParse({ output: null, tool_calls: ["lesson_complete"] }).success);

// Candidates: `:no-tools` keeps the profile; an unknown id is refused instead of falling back to Claude.
assert.equal(profileOf("custom-qwen3-32b:no-tools"), "custom-qwen3-32b");
assert.ok(missingFor("no-such-model").length > 0);
assert.equal(ocpModelOf("ocp:claude-sonnet-5-5:no-tools"), "claude-sonnet-5-5");
assert.equal(ocpModelOf("claude-sonnet-5-5"), null);
{
  const saved = { url: process.env.CLAUDE_OCP_URL, key: process.env.CLAUDE_OCP_KEY };
  delete process.env.CLAUDE_OCP_URL;
  assert.deepEqual(missingFor("ocp:claude-sonnet-5-5"), ["CLAUDE_OCP_URL", "CLAUDE_OCP_KEY"]);
  process.env.CLAUDE_OCP_URL = "https://ocp.test/v1";
  process.env.CLAUDE_OCP_KEY = "k";
  assert.deepEqual(missingFor("ocp:claude-sonnet-5-5"), []);
  for (const [k, v] of [["CLAUDE_OCP_URL", saved.url], ["CLAUDE_OCP_KEY", saved.key]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
assert.deepEqual(SUITES.map((s) => s.name), ["tutor-turns"]);

// The judge through the OCP proxy: one OpenAI chat request, the verdict parsed, a proxy error not judged.
{
  assert.equal(ocpEnv({ CLAUDE_OCP_URL: "https://p/v1/", CLAUDE_OCP_KEY: "k" })?.url, "https://p/v1");
  assert.equal(ocpEnv({ CLAUDE_OCP_URL: "https://p/v1" }), null);
  const sent: { url: string; init: RequestInit }[] = [];
  const reply = (status: number, body: unknown) => (async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  const ok = reply(200, { choices: [{ message: { content: 'Sure: {"overall": 4, "note": "fine"}' } }] });
  const judge = llmJudge({ model: "claude-opus-5-5", system: "S", keys: ["overall"], build: () => ({ cached: "C", text: "T" }), ask: ocpAsk({ url: "https://p/v1", key: "k" }, ok) });
  const scored = await judge.evaluator({ inputs: {}, outputs: {} });
  assert.deepEqual(scored.results, [{ key: "overall", score: 4, comment: "fine" }]);
  assert.equal(sent[0]!.url, "https://p/v1/chat/completions");
  assert.equal((sent[0]!.init.headers as Record<string, string>).authorization, "Bearer k");
  assert.deepEqual(JSON.parse(String(sent[0]!.init.body)).messages, [{ role: "system", content: "S" }, { role: "user", content: "C\n\nT" }]);
  const failing = llmJudge({ model: "m", system: "S", keys: ["overall"], build: () => ({ text: "T" }), ask: ocpAsk({ url: "https://p/v1", key: "k" }, reply(500, { error: { message: "no model" } })) });
  await assert.rejects(failing.evaluator({ inputs: {}, outputs: {} }), /HTTP 500: no model/);
  assert.deepEqual(failing.stats, { expected: 1, judged: 0 });
}

// The mirror: a changed example keeps its id (updated in place), so earlier experiments still find it.
{
  const calls: Record<string, unknown[]> = {};
  const record = (name: string) => async (arg: unknown) => void (calls[name] = [...(calls[name] ?? []), arg]);
  const ex = (key: string, text: string) => ({ inputs: { text }, outputs: { text }, split: "s", metadata: { key } });
  // Learn the stored hash of an unchanged example from a first mirror into an empty dataset.
  const created: { metadata: { key: string; hash: string } }[] = [];
  await mirrorDataset(
    { hasDataset: async () => true, readDataset: async () => ({ id: "ds" }), async *listExamples() {}, createExamples: async (e: never[]) => void created.push(...e) } as never,
    "d",
    "",
    [ex("same", "a"), ex("edit", "b"), ex("gone", "c")],
  );
  const stored = created.map((e, i) => ({ id: `id-${i}`, metadata: e.metadata }));
  const result = await mirrorDataset(
    {
      hasDataset: async () => true,
      readDataset: async () => ({ id: "ds" }),
      async *listExamples() {
        yield* stored;
      },
      deleteExamples: record("delete"),
      updateExamples: record("update"),
      createExamples: record("create"),
    } as never,
    "d",
    "",
    [ex("same", "a"), ex("edit", "b2"), ex("new", "d")],
  );
  assert.deepEqual(result, { id: "ds", added: 1, replaced: 1, removed: 1, unchanged: 1 });
  assert.deepEqual(calls.delete, [["id-2"]]);
  assert.deepEqual((calls.update?.[0] as { id: string; inputs: unknown }[]).map((u) => [u.id, u.inputs]), [["id-1", { text: "b2" }]]);
  assert.deepEqual((calls.create?.[0] as { metadata: { key: string } }[]).map((c) => c.metadata.key), ["new"]);
}

console.log("✓ eval checks passed");
process.exit(0);

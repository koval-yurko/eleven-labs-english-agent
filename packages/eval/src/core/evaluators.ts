import Anthropic from "@anthropic-ai/sdk";
import type { EvaluationResult, EvaluatorT } from "langsmith/evaluation";
import { z } from "zod";

/** What every evaluator gets from LangSmith's `evaluate()` (the part the evaluators here read). */
export interface EvaluatorArgs {
  inputs: Record<string, unknown>;
  outputs: Record<string, unknown>;
  referenceOutputs?: Record<string, unknown>;
}
export type Evaluator = EvaluatorT;

/** The timing fields a suite's target returns, so `latency()` can score any suite. */
export type TimedOutput = {
  /** First text or tool call, from the request start; null when nothing came. */
  ttft_ms: number | null;
  total_ms: number;
  output_tokens: number;
  /** Failed attempts, the client's own retries included. */
  failed_attempts: number;
  http_429: number;
  error: string | null;
};

/** ttft_ms, total_ms, output_tokens, error, http_429. */
export function latency() {
  return ({ outputs }: EvaluatorArgs) => {
    const out = outputs as unknown as TimedOutput;
    return {
      results: [
        ...(out.ttft_ms === null ? [] : [{ key: "ttft_ms", score: out.ttft_ms }]),
        { key: "total_ms", score: out.total_ms },
        { key: "output_tokens", score: out.output_tokens },
        { key: "error", score: out.error ? 1 : 0, comment: out.error ?? undefined },
        { key: "http_429", score: out.http_429 },
      ],
    };
  };
}

/** `<field>_match`: 1 when the output's list holds the same names as the reference's, in any order. */
export function sameSet(field: string) {
  return ({ outputs, referenceOutputs }: EvaluatorArgs) => {
    const a = (outputs[field] as string[] | undefined) ?? [];
    const b = (referenceOutputs?.[field] as string[] | undefined) ?? [];
    const same = [...a].sort().join() === [...b].sort().join();
    return { key: `${field}_match`, score: outputs.error ? 0 : Number(same) };
  };
}

export interface JudgeRequest {
  /** Repeats across many examples (a lesson's system prompt): sent with prompt caching. */
  cached?: string;
  text: string;
}

export interface Judge {
  evaluator: (args: EvaluatorArgs) => Promise<{ results: EvaluationResult[] }>;
  /** Examples the judge should have scored, and those it did. A run is complete when they are equal. */
  stats: { expected: number; judged: number };
}

/** The OCP proxy (Claude behind an OpenAI Chat Completions API), when CLAUDE_OCP_URL and CLAUDE_OCP_KEY are set. */
export function ocpEnv(env: NodeJS.ProcessEnv = process.env): { url: string; key: string } | null {
  const url = env.CLAUDE_OCP_URL?.trim();
  const key = env.CLAUDE_OCP_KEY?.trim();
  return url && key ? { url: url.replace(/\/+$/, ""), key } : null;
}

/** The judge can run: through the proxy or with an Anthropic key. */
export const hasJudgeEnv = () => ocpEnv() !== null || Boolean(process.env.ANTHROPIC_API_KEY?.trim());

type Ask = (model: string, system: string, request: JudgeRequest) => Promise<string>;

/** Anthropic SDK, with prompt caching on the repeated part. */
function anthropicAsk(): Ask {
  const anthropic = new Anthropic();
  return async (model, system, request) => {
    const res = await anthropic.messages.create({
      model,
      max_tokens: 4096,
      system,
      messages: [
        {
          role: "user",
          content: [
            ...(request.cached ? [{ type: "text" as const, text: request.cached, cache_control: { type: "ephemeral" as const } }] : []),
            { type: "text" as const, text: request.text },
          ],
        },
      ],
    });
    return res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  };
}

/**
 * The OCP proxy over plain fetch. No prompt caching (the proxy has none). A status other than 200
 * or an `error` body throws, so the call counts as not judged. docs/2026-12-05-ocp-claude-proxy-for-eval.md.
 */
export function ocpAsk(ocp: { url: string; key: string }, fetchFn: typeof fetch = fetch): Ask {
  return async (model, system, request) => {
    const res = await fetchFn(`${ocp.url}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${ocp.key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        max_tokens: 4096,
        messages: [
          { role: "system", content: system },
          { role: "user", content: [request.cached, request.text].filter(Boolean).join("\n\n") },
        ],
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { choices?: { message?: { content?: string | null } }[]; error?: { message?: string } };
    if (!res.ok || body.error) throw new Error(`OCP judge HTTP ${res.status}: ${body.error?.message ?? "no error message"}`);
    return body.choices?.[0]?.message?.content ?? "";
  };
}

/**
 * An LLM judge: scores `keys` 1-5 plus a note, from a JSON answer checked with zod. `build` returns
 * null for an example the judge must skip (a failed reply, no reference). A call that fails counts
 * as expected but not judged, so the summary can refuse to pass a partial score as a whole one.
 * Through the OCP proxy when its env is set, else the Anthropic SDK (not LangChain: the 5.5 models
 * refuse the forced tool choice LangChain's structured output sends).
 */
export function llmJudge(opts: {
  model: string;
  system: string;
  keys: readonly string[];
  build: (args: EvaluatorArgs) => Promise<JudgeRequest | null> | JudgeRequest | null;
  ask?: Ask;
}): Judge {
  const ocp = ocpEnv();
  const ask = opts.ask ?? (ocp ? ocpAsk(ocp) : anthropicAsk());
  const Verdict = z.object({
    ...Object.fromEntries(opts.keys.map((k) => [k, z.number().int().min(1).max(5)])),
    note: z.string(),
  });
  const stats = { expected: 0, judged: 0 };
  const evaluator = async (args: EvaluatorArgs): Promise<{ results: EvaluationResult[] }> => {
    const request = await opts.build(args);
    if (!request) return { results: [] };
    stats.expected += 1;
    const text = await ask(opts.model, opts.system, request);
    const verdict = Verdict.parse(JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1))) as Record<string, number | string>;
    stats.judged += 1;
    return {
      results: opts.keys.map((key, i) => ({ key, score: verdict[key] as number, ...(i === opts.keys.length - 1 ? { comment: String(verdict.note) } : {}) })),
    };
  };
  return { evaluator, stats };
}

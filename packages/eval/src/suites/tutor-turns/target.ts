import { APIStatusError, initializeLogger, llm } from "@livekit/agents";
import { createLlmFor, resolveLlmProfile } from "@tutor/llm/llm-profiles";
import { OpenAiCompatLLM } from "@tutor/llm/openai-compat-llm";
import { LESSON_COMPLETE_TOOL, LESSON_COMPLETE_TOOL_FIRST, SAVE_WORDS_TOOL } from "@tutor/llm/tools";

import { ocpEnv, type TimedOutput } from "../../core/evaluators.ts";
import type { TutorInputs } from "./schema.ts";

/**
 * One example → one request through `@tutor/llm`'s `createLlmFor`, the adapter a lesson uses, so the
 * eval measures what a lesson sends. The tools carry their real definitions and never run: only
 * their calls are recorded.
 */

// The adapters log through LiveKit's logger, which must exist before the first request.
initializeLogger({ pretty: true, level: "warn" });

export type TutorOutput = TimedOutput & {
  output: { role: "assistant"; content: string };
  tool_calls: string[];
};

/** `<id>:no-tools` sends no tools, for an endpoint that refuses them. */
const NO_TOOLS = ":no-tools";
export const profileOf = (id: string) => (id.endsWith(NO_TOOLS) ? id.slice(0, -NO_TOOLS.length) : id);

/**
 * `ocp:<model>`: a Claude model through the OCP proxy, for the eval only; the worker never runs it.
 * Quality only: the proxy sends the whole reply in 1 chunk at the end (TTFT = total time), ignores
 * `max_tokens` and reports 0 tokens. docs/2026-12-04-llm-eval-design-v2.md §15.
 */
const OCP = "ocp:";
export const ocpModelOf = (id: string) => (profileOf(id).startsWith(OCP) ? profileOf(id).slice(OCP.length) : null);

/**
 * The proxy sends nothing until the reply is complete, so the 10 s first-byte timeout cuts long
 * replies, and each retry spends its daily request quota (100 per key). One try, 3 minutes.
 */
const OCP_CONN = { maxRetry: 0, retryIntervalMs: 2_000, timeoutMs: 180_000 };

function llmFor(id: string, maxTokens?: number): llm.LLM {
  const model = ocpModelOf(id);
  const ocp = ocpEnv();
  if (model === null || !ocp) return createLlmFor(profileOf(id), { maxTokens });
  return new OpenAiCompatLLM({ baseUrl: ocp.url, apiKey: ocp.key, model, maxTokens });
}

/** Why a candidate cannot run. An unknown id would silently fall back to Claude and be scored under the wrong name. */
export function missingFor(id: string): string[] {
  if (ocpModelOf(id) !== null) return ocpEnv() ? [] : ["CLAUDE_OCP_URL", "CLAUDE_OCP_KEY"];
  const { profile, fellBack } = resolveLlmProfile(profileOf(id));
  return fellBack ? ["a known LLM profile (@tutor/llm/llm-profiles)"] : profile.secrets.filter((name) => !process.env[name]);
}

const recordOnly = async () => undefined;
// A profile with `endLessonToolFirst` gets the tool-first `lesson_complete`, as its lessons do.
const toolsFor = (toolFirst: boolean) => {
  const complete = toolFirst ? LESSON_COMPLETE_TOOL_FIRST : LESSON_COMPLETE_TOOL;
  return {
    [SAVE_WORDS_TOOL.name]: llm.tool({ description: SAVE_WORDS_TOOL.description, parameters: SAVE_WORDS_TOOL.parameters, execute: recordOnly }),
    [complete.name]: llm.tool({ description: complete.description, parameters: complete.parameters, execute: recordOnly }),
  };
};

export function tutorTarget(id: string, systemPrompt: (inputs: TutorInputs) => Promise<string>) {
  const models = new Map<number | undefined, llm.LLM>();
  const modelFor = (maxTokens: number | undefined) => {
    if (!models.has(maxTokens)) models.set(maxTokens, llmFor(id, maxTokens));
    return models.get(maxTokens)!;
  };
  const withTools = !id.endsWith(NO_TOOLS);
  const connOptions = ocpModelOf(id) !== null ? OCP_CONN : undefined;
  const TOOLS = toolsFor(resolveLlmProfile(profileOf(id)).profile.endLessonToolFirst === true);

  return async (raw: Record<string, unknown>): Promise<TutorOutput> => {
    const inputs = raw as unknown as TutorInputs;
    const model = modelFor(inputs.max_tokens);
    const chatCtx = llm.ChatContext.empty();
    chatCtx.addMessage({ role: "system", content: await systemPrompt(inputs) });
    for (const m of inputs.messages) chatCtx.addMessage({ role: m.role, content: m.content });
    const toolCtx = Object.fromEntries(Object.entries(TOOLS).filter(([name]) => withTools && inputs.tools.includes(name as never)));

    const out: TutorOutput = {
      output: { role: "assistant", content: "" },
      tool_calls: [],
      ttft_ms: null,
      total_ms: 0,
      output_tokens: 0,
      failed_attempts: 0,
      http_429: 0,
      error: null,
    };
    let lastError = "";
    const onError = ({ error }: { error: unknown }) => {
      out.failed_attempts += 1;
      lastError = error instanceof Error ? `${error.name}: ${error.message.slice(0, 300)}` : String(error);
      if (error instanceof APIStatusError && error.statusCode === 429) out.http_429 += 1;
    };
    model.on("error", onError);
    const t0 = performance.now();
    try {
      for await (const chunk of model.chat({ chatCtx, toolCtx, connOptions })) {
        const calls = chunk.delta?.toolCalls ?? [];
        if (out.ttft_ms === null && (chunk.delta?.content || calls.length)) out.ttft_ms = Math.round(performance.now() - t0);
        out.output.content += chunk.delta?.content ?? "";
        out.tool_calls.push(...calls.map((c) => c.name));
        if (chunk.usage) out.output_tokens = chunk.usage.completionTokens;
      }
    } catch (e) {
      out.error = e instanceof Error ? `${e.name}: ${e.message.slice(0, 300)}` : String(e);
    } finally {
      model.off("error", onError);
    }
    // The framework can end the stream quietly after a final failure; the error event still says why.
    if (!out.error && out.failed_attempts > 0 && !out.output.content && out.tool_calls.length === 0) out.error = lastError;
    out.total_ms = Math.round(performance.now() - t0);
    out.output.content = out.output.content.trim();
    return out;
  };
}

/** Wakes the endpoint (an endpoint that scales to 0 wakes here) and times it, apart from the requests. */
export async function coldStartMs(id: string): Promise<number> {
  const warm = llmFor(id);
  const t0 = performance.now();
  await (warm as unknown as { _prewarmImpl(signal: AbortSignal): Promise<void> })
    ._prewarmImpl(new AbortController().signal)
    .catch((e: unknown) => console.warn(`  wake-up failed: ${String(e)}`));
  return Math.round(performance.now() - t0);
}

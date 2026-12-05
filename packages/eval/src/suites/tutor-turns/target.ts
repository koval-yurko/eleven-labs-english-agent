import { APIStatusError, initializeLogger, llm } from "@livekit/agents";
import { createLlmFor, resolveLlmProfile } from "@tutor/llm/llm-profiles";
import { LESSON_COMPLETE_TOOL, SAVE_WORDS_TOOL } from "@tutor/llm/tools";

import type { TimedOutput } from "../../core/evaluators.ts";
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

/** `<id>:no-tools` sends no tools, for an endpoint that refuses them (LLM-A Gemma: HTTP 400 on `tools`). */
const NO_TOOLS = ":no-tools";
export const profileOf = (id: string) => (id.endsWith(NO_TOOLS) ? id.slice(0, -NO_TOOLS.length) : id);

/** Why a candidate cannot run. An unknown id would silently fall back to Claude and be scored under the wrong name. */
export function missingFor(id: string): string[] {
  const { profile, fellBack } = resolveLlmProfile(profileOf(id));
  return fellBack ? ["a known LLM profile (@tutor/llm/llm-profiles)"] : profile.secrets.filter((name) => !process.env[name]);
}

const recordOnly = async () => undefined;
const TOOLS = {
  [SAVE_WORDS_TOOL.name]: llm.tool({ description: SAVE_WORDS_TOOL.description, parameters: SAVE_WORDS_TOOL.parameters, execute: recordOnly }),
  [LESSON_COMPLETE_TOOL.name]: llm.tool({ description: LESSON_COMPLETE_TOOL.description, parameters: LESSON_COMPLETE_TOOL.parameters, execute: recordOnly }),
};

export function tutorTarget(id: string, systemPrompt: (inputs: TutorInputs) => Promise<string>) {
  const models = new Map<number | undefined, llm.LLM>();
  const modelFor = (maxTokens: number | undefined) => {
    if (!models.has(maxTokens)) models.set(maxTokens, createLlmFor(profileOf(id), { maxTokens }));
    return models.get(maxTokens)!;
  };
  const withTools = !id.endsWith(NO_TOOLS);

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
      for await (const chunk of model.chat({ chatCtx, toolCtx })) {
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
  const warm = createLlmFor(profileOf(id), {});
  const t0 = performance.now();
  await (warm as unknown as { _prewarmImpl(signal: AbortSignal): Promise<void> })
    ._prewarmImpl(new AbortController().signal)
    .catch((e: unknown) => console.warn(`  wake-up failed: ${String(e)}`));
  return Math.round(performance.now() - t0);
}

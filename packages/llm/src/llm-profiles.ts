/**
 * The LLM registry, the same shape as `tts-profiles.ts`. A version names an LLM (`PromptVersion.llm`
 * → dispatch metadata `llm`); the worker builds it here.
 *
 * - A key of `LLM_PROFILES`: that profile. The key names the exact model (project decision: no env
 *   override for the model); only the endpoint and its key come from env.
 * - Any `claude-*` id: `ClaudeLLM` on that model, which is how every existing version runs.
 * - Anything else: Claude on `DEFAULT_MODEL`, and the worker logs it.
 *
 * Testing a custom LLM is then: add an entry here, add a version that names it, put its env in
 * `.env.example`. docs/2026-12-02-livekit-own-llm-stt-tts-endpoints.md §1.4.
 */
import type { llm } from "@livekit/agents";
import { ClaudeLLM, DEFAULT_MODEL, type ClaudeLLMOptions } from "./claude-llm.ts";
import { OpenAiCompatLLM } from "./openai-compat-llm.ts";

/** What `agent.ts` hands every LLM: the turn-ledger hook and the chunked-lesson output cap. */
export type LlmHooks = Pick<ClaudeLLMOptions, "onCompletion" | "maxTokens">;

export interface LlmProfile {
  label: string;
  /** Env vars that must all be set. */
  secrets: readonly string[];
  /** The learner options this profile reads (none yet: a version's customization has no `llm` stage). */
  accepts: readonly string[];
  create(hooks: LlmHooks): llm.LLM;
  /**
   * `lesson_complete` in tool-first order (call first, wrap-up after the tool result), for a model
   * that cannot call a tool after text in the same reply. See `lesson-complete-tool.ts`.
   */
  endLessonToolFirst?: boolean;
}

const env = (name: string): string | undefined => process.env[name] || undefined;

function claudeProfile(model: string): LlmProfile {
  return {
    label: `Claude (${model})`,
    secrets: ["ANTHROPIC_API_KEY"],
    accepts: [],
    create: (hooks) => new ClaudeLLM({ model, ...hooks }),
  };
}

/** A model behind our own OpenAI-compatible endpoint (vLLM, SGLang): `CUSTOM_LLM_URL` is its `/v1` root. */
function customProfile(model: string): LlmProfile {
  return {
    label: `Custom OpenAI-compatible endpoint (${model})`,
    secrets: ["CUSTOM_LLM_URL"],
    accepts: [],
    create: (hooks) =>
      new OpenAiCompatLLM({ baseUrl: env("CUSTOM_LLM_URL")!, apiKey: env("CUSTOM_LLM_API_KEY"), model, ...hooks }),
  };
}

/**
 * LLM-A Gemma 4 12B (QAT, 4 bit, vLLM) behind our Google API Gateway, Modal platform. The key goes
 * in `x-api-key`; the model scales to 0, so `/health` wakes it when the session starts.
 * Tool calling: enabled on the server since 2026-12-04 (until then every request with tools got
 * HTTP 400, and this profile sent none with `toolCalling: false`). Known gap, checked live
 * 2026-12-04: after text in the same reply Gemma did not call the tool (report §7.2); the server fix of
 * custom-models-inference#1 made it 3–4 of 5 (§7.3), so this profile ends a lesson tool-first.
 * docs/2026-12-02-livekit-own-llm-stt-tts-endpoints.md §7.
 */
const GEMMA_4_12B_URL = "https://llm-a-gemma4-727725416031.europe-west1.gateway.dev/modal";

export const LLM_PROFILES: Record<string, LlmProfile> = {
  "custom-qwen3-32b": customProfile("Qwen/Qwen3-32B"),
  "custom-gemma-4-12b": {
    label: "LLM-A Gemma 4 12B (our gateway, Modal)",
    endLessonToolFirst: true,
    secrets: ["GEMMA_API_KEY"],
    accepts: [],
    create: (hooks) =>
      new OpenAiCompatLLM({
        baseUrl: `${GEMMA_4_12B_URL}/v1`,
        model: "gemma-4-12b",
        apiKey: env("GEMMA_API_KEY"),
        apiKeyHeader: "x-api-key",
        wakeUrl: `${GEMMA_4_12B_URL}/health`,
        ...hooks,
      }),
  },
};

/** A dispatch's `llm` → a profile: unknown falls back to Claude on `DEFAULT_MODEL`, and says so. */
export function resolveLlmProfile(id: string | undefined): { id: string; profile: LlmProfile; fellBack: boolean } {
  if (id && LLM_PROFILES[id]) return { id, profile: LLM_PROFILES[id]!, fellBack: false };
  if (id?.startsWith("claude-")) return { id, profile: claudeProfile(id), fellBack: false };
  return { id: DEFAULT_MODEL, profile: claudeProfile(DEFAULT_MODEL), fellBack: id !== undefined };
}

export function createLlmFor(id: string | undefined, hooks: LlmHooks): llm.LLM {
  const { id: resolved, profile, fellBack } = resolveLlmProfile(id);
  if (fellBack) console.log(`[worker] unknown LLM "${id}", falling back to ${resolved}`);
  const missing = profile.secrets.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(`LLM profile "${resolved}" (${profile.label}) needs ${missing.join(", ")} — set it as a worker secret.`);
  }
  return profile.create(hooks);
}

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

export const LLM_PROFILES: Record<string, LlmProfile> = {
  "custom-qwen3-32b": customProfile("Qwen/Qwen3-32B"),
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

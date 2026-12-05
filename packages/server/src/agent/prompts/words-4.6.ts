/**
 * words-4.6 — the chunked podcast lesson (`words-4.2`'s prompt and `autoContinue`) on our own LLM:
 * LLM-A Gemma 4 12B behind our gateway (LLM profile `custom-gemma-4-12b`), with the Voicebox STT and
 * TTS of `words-4.5` on the Mac worker. So the whole voice loop runs on our own endpoints.
 *
 * Chunked on purpose: Gemma's first replies are slower than Claude's, and a chunk keeps each reply
 * short. The profile ends a lesson tool-first (`lesson_complete` before the wrap-up), the order this
 * model can follow; the chunked prompt's "call it after the wrap-up" sentence still gave 5 of 5
 * clean endings in the live test. The first lesson after an idle time waits for the model to start
 * (1–5 min). Research: docs/2026-12-02-livekit-own-llm-stt-tts-endpoints.md §7.
 *
 * Only the Mac worker can serve it (Voicebox STT), and that worker needs GEMMA_API_KEY.
 */
import { PODCAST_LESSON_CHUNKED_PROMPT } from "./podcast-lesson-chunked";
import words45 from "./words-4.5";
import type { PromptVersion } from "./types";

const version: PromptVersion = {
  ...words45,
  version: "words-4.6",
  label: "4.6 · LiveKit — podcast lesson in chunks, Gemma 4 12B + Voicebox STT/TTS (Mac worker)",
  prompt: PODCAST_LESSON_CHUNKED_PROMPT,
  autoContinue: true,
  llm: "custom-gemma-4-12b",
};

export default version;

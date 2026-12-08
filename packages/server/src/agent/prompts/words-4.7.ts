/**
 * words-4.7 — the chunked podcast lesson of `words-4.2` (Claude, Deepgram Flux STT) spoken by our own
 * TTS: TTS-B Qwen3-TTS behind our gateway, a clone of the voice "Men 1" (TTS profile `tts-b-men-1`).
 * The gateway is public, so the LiveKit Cloud worker serves it; it needs the TTS_B_API_KEY secret.
 *
 * The first lesson after an idle time waits for TTS-B to start (about 3 min, then one warm-up
 * synthesis), with `tutor.warmup` progress on the phone. Research:
 * docs/2026-12-02-livekit-own-llm-stt-tts-endpoints.md §9.
 */
import words42 from "./words-4.2";
import type { PromptVersion } from "./types";

const version: PromptVersion = {
  ...words42,
  version: "words-4.7",
  label: "4.7 · LiveKit — podcast lesson in chunks, TTS-B Qwen3-TTS \"Men 1\" (our gateway)",
  tts: "tts-b-men-1",
};

export default version;

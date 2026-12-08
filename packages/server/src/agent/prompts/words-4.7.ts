/**
 * words-4.7 — the chunked podcast lesson of `words-4.2` (Claude) on our own speech endpoints: TTS-B
 * Qwen3-TTS behind our gateway, a clone of the voice "Men 1" (TTS profile `tts-b-men-1`), and STT-B
 * Whisper large-v3 turbo, streaming over `/v1/listen` (STT profile `custom-whisper-large-v3-turbo`).
 * The gateways are public, so the LiveKit Cloud worker serves it; it needs TTS_B_API_KEY and
 * STT_B_API_KEY (and SST_A_API_KEY for STT-A).
 *
 * The learner may switch the STT to STT-A Qwen3-ASR 1.7B (batch: each turn waits 0.7–3 s for its text
 * after the learner stops) or back to Deepgram Flux, to compare them on the same lesson.
 *
 * The first lesson after an idle time waits for the containers to start (1–5 min, all at once; TTS-B
 * then makes one warm-up synthesis), with `tutor.warmup` progress on the phone. Research:
 * docs/2026-12-02-livekit-own-llm-stt-tts-endpoints.md §9, §10, §12.
 */
import words42 from "./words-4.2";
import type { PromptVersion } from "./types";

const version: PromptVersion = {
  ...words42,
  version: "words-4.7",
  label: "4.7 · LiveKit — podcast lesson in chunks, own STT (Whisper turbo) + TTS-B \"Men 1\"",
  stt: "custom-whisper-large-v3-turbo",
  tts: "tts-b-men-1",
  customization: {
    fields: [
      {
        key: "sttModel",
        target: "stt.profile",
        kind: "select",
        label: "Speech recognition",
        help: "Our own models start in 1–5 minutes after an idle time.",
        default: "custom-whisper-large-v3-turbo",
        options: [
          { value: "custom-whisper-large-v3-turbo", label: "Whisper large-v3 turbo (own, streaming)" },
          { value: "custom-qwen3-asr-1.7b", label: "Qwen3-ASR 1.7B (own, batch)", help: "Slower: the text comes after you stop" },
          { value: "deepgram", label: "Deepgram Flux (cloud)" },
        ],
      },
    ],
  },
};

export default version;

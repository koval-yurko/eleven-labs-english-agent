/**
 * words-4.8 — `words-4.7` with both speech models served from the Mac at models.kovalchuk.win
 * instead of the gateways: STT-B Whisper large-v3 turbo (STT profile `local-mac-stt-b`) and TTS-B
 * Qwen3-TTS with the voice "Men 1" (TTS profile `local-mac-tts-b`). Same models, same protocols, one
 * key: LOCAL_API_KEY. The worker on the Mac serves it too (`worker: "local"`, dispatched to
 * `tutor-local`), so the whole pipeline but the LLM runs on the Mac; when that worker or the models
 * are not running, a lesson on this version gets no tutor.
 *
 * The learner may switch the STT back to the gateway's Whisper turbo, to STT-A Qwen3-ASR 1.7B or to
 * Deepgram Flux, to compare them on the same lesson.
 */
import words47 from "./words-4.7";
import type { PromptVersion } from "./types";

const version: PromptVersion = {
  ...words47,
  version: "words-4.8",
  label: "4.8 · LiveKit — podcast lesson in chunks, STT-B + TTS-B \"Men 1\" on the local Mac (Mac worker)",
  stt: "local-mac-stt-b",
  tts: "local-mac-tts-b",
  worker: "local",
  customization: {
    fields: [
      {
        key: "sttModel",
        target: "stt.profile",
        kind: "select",
        label: "Speech recognition",
        help: "The gateway models start in 1–5 minutes after an idle time.",
        default: "local-mac-stt-b",
        options: [
          { value: "local-mac-stt-b", label: "Whisper large-v3 turbo (local Mac, streaming)" },
          { value: "custom-whisper-large-v3-turbo", label: "Whisper large-v3 turbo (gateway, streaming)" },
          { value: "custom-qwen3-asr-1.7b", label: "Qwen3-ASR 1.7B (gateway, batch)", help: "Slower: the text comes after you stop" },
          { value: "deepgram", label: "Deepgram Flux (cloud)" },
        ],
      },
    ],
  },
};

export default version;

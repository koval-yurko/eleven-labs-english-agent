/**
 * The TTS registry: one entry per voice stage the worker can speak with. A version names a profile
 * (`PromptVersion.tts` → dispatch metadata `tts`); the worker builds it here. Testing a new TTS is
 * then: add an entry (and an adapter if LiveKit has no plugin for it), add a `words-4.N` module that
 * names it, put its key in `.env.example`. Nothing else in the worker changes.
 *
 * Every profile lists the secrets it needs, so a lesson on a profile whose key is missing fails at
 * session start with the variable's name — not as a silent lesson (docs/2026-10-02-livekit-silent-tts-on-spent-quota.md).
 * Model, voice and region are env overrides with in-code defaults, like `DEEPGRAM_TTS_MODEL`.
 */
import type { tts } from "@livekit/agents";
import * as deepgram from "@livekit/agents-plugin-deepgram";
import { QwenTTS } from "./qwen-tts.ts";
import { TtsBTTS, wavDataUrl } from "./tts-b.ts";
import { DEFAULT_PARAGRAPH_PAUSE_MS, DEFAULT_SENTENCE_PAUSE_MS, VoiceboxTTS, type VoiceboxTransport } from "./voicebox-tts.ts";
import { splitOptions, stringOption, type ProfileOptions } from "./profile-options.ts";

export interface TtsProfile {
  label: string;
  /** Env vars that must all be set. */
  secrets: readonly string[];
  /**
   * The learner options (`tts.<key>` in a version's customization) this profile reads. Its own
   * vocabulary: a new provider adds its keys here and nowhere else. The worker drops and logs the rest.
   */
  accepts: readonly string[];
  /** `options` holds only keys from `accepts`. */
  create(options?: ProfileOptions): tts.TTS;
}

export const DEFAULT_TTS_PROFILE = "deepgram";
export const DEFAULT_TTS_MODEL = "aura-2-asteria-en";
/**
 * "Men 1", the voice profile in this Mac's Voicebox; both `voicebox` (words-4.3) and `voicebox-local`
 * (words-4.4) speak with it. Until 2026-10-27 it was "Qwen Clone Demo" (8a956f8e-0145-488a-b176-6efa64c20403).
 * Another machine sets `VOICEBOX_PROFILE_ID`.
 */
export const DEFAULT_VOICEBOX_PROFILE_ID = "6536ab39-8909-4528-8327-27d61a390e45";
/**
 * "Woman 2", the voice of `words-4.5` (`voicebox-local-woman-2`). A fixed voice on purpose:
 * VOICEBOX_PROFILE_ID does not change it, so a `.env` value cannot turn 4.5 back into "Men 1".
 */
export const VOICEBOX_WOMAN_2_PROFILE_ID = "b3b92303-6ba8-40e9-a1c6-6b13be5452ce";
/**
 * The voices a learner may pick (`tts.voice` in a version's customization), by name. A version names
 * a voice, never a Voicebox id: the ids are this Mac's and live only here, so a version cannot hold
 * a stale copy of one.
 */
export const VOICEBOX_VOICES: Readonly<Record<string, { name: string; profileId: string }>> = {
  "woman-2": { name: "Woman 2", profileId: VOICEBOX_WOMAN_2_PROFILE_ID },
  "men-1": { name: "Men 1", profileId: DEFAULT_VOICEBOX_PROFILE_ID },
};
/**
 * The TTS worker of Voicebox YK on this Mac. Since 0.8.0 the app runs TTS and STT as separate processes,
 * and the main server (17593) refuses `/tts/ws` while it has workers.
 */
export const DEFAULT_VOICEBOX_TTS_URL = "http://127.0.0.1:17494";

const env = (name: string): string | undefined => process.env[name] || undefined;

/**
 * Voicebox (local Qwen3-TTS voice clone). Nothing is required: every value has a default that works
 * with a local worker and the local app. A LiveKit Cloud worker cannot reach 127.0.0.1, so it needs
 * VOICEBOX_TTS_URL (the tunnel to the TTS worker) and VOICEBOX_API_KEY — docs/2026-10-25-voicebox-custom-build-streaming-api.md
 * in the Voice-Agent project. `ws`: one `/tts/ws` session per reply; `http`: one `POST /tts/stream`
 * per sentence. `local: true` ignores VOICEBOX_TTS_URL and VOICEBOX_API_KEY and always uses this Mac's TTS
 * worker (VOICEBOX_LOCAL_TTS_URL, default 127.0.0.1:17494): the Mac worker shares its `.env` with the Cloud worker's
 * secret sync, so VOICEBOX_TTS_URL there is the tunnel.
 */
/** A voice name → its Voicebox id; an unknown name keeps the profile's own voice, and says so. */
function chosenVoice(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const found = VOICEBOX_VOICES[name];
  if (!found) console.log(`[voicebox] unknown voice "${name}", the profile's own voice is used`);
  return found?.profileId;
}

function voiceboxProfile(
  transport: VoiceboxTransport,
  { local = false, voice }: { local?: boolean; voice?: { name: string; profileId: string } } = {},
): TtsProfile {
  return {
    label:
      `Voicebox (${local ? "this Mac" : "local Qwen3-TTS voice clone"}, ${transport === "ws" ? "/tts/ws" : "/tts/stream"}` +
      `${voice ? `, "${voice.name}"` : ""})`,
    secrets: [],
    // `voice`: a name from VOICEBOX_VOICES. `model`: the Qwen3-TTS `model_size` (`1.7B`, `0.6B`).
    accepts: ["voice", "model"],
    create: (options = {}) =>
      new VoiceboxTTS({
        url: (local ? env("VOICEBOX_LOCAL_TTS_URL") : env("VOICEBOX_TTS_URL")) ?? DEFAULT_VOICEBOX_TTS_URL,
        profileId:
          chosenVoice(stringOption(options, "voice")) ?? voice?.profileId ?? env("VOICEBOX_PROFILE_ID") ?? DEFAULT_VOICEBOX_PROFILE_ID,
        apiKey: local ? undefined : env("VOICEBOX_API_KEY"),
        language: env("VOICEBOX_LANGUAGE") ?? "en",
        modelSize: stringOption(options, "model") ?? env("VOICEBOX_MODEL_SIZE") ?? "1.7B",
        intervalMs: Number(env("VOICEBOX_INTERVAL_MS") ?? 320),
        transport,
        sentencePauseMs: Number(env("VOICEBOX_SENTENCE_PAUSE_MS") ?? DEFAULT_SENTENCE_PAUSE_MS),
        paragraphPauseMs: Number(env("VOICEBOX_PARAGRAPH_PAUSE_MS") ?? DEFAULT_PARAGRAPH_PAUSE_MS),
      }),
  };
}

/** TTS-B Qwen3-TTS behind our gateway (Modal); reachable from the Mac and from LiveKit Cloud. */
export const TTS_B_URL = "https://tts-b-qwen3-tts-727725416031.europe-west1.gateway.dev/modal";
/** The same TTS-B server on the Mac, public at models.kovalchuk.win; the key is LOCAL_API_KEY. */
export const LOCAL_MAC_TTS_URL = "https://models.kovalchuk.win/tts-b";
/**
 * "Men 1" for TTS-B: the first 8.2 s of the English sample of the Voicebox profile "Men 1", and its
 * exact words. A file in the worker because TTS-B has no voice ids: every request sends it.
 */
const TTS_B_MEN_1 = {
  clip: new URL("../voices/men-1.wav", import.meta.url).pathname,
  text: "Hello, and welcome to your English lesson. I will be your teacher today. We are going to learn ten new words about travel.",
};

/** A TTS-B server speaking as "Men 1": one request per sentence, the key sent as `x-api-key`. */
function ttsBMen1(label: string, baseUrl: string, keyName: string): TtsProfile {
  return {
    label,
    secrets: [keyName],
    accepts: [],
    create: () =>
      new TtsBTTS({
        baseUrl,
        apiKey: process.env[keyName] ?? "",
        refAudio: wavDataUrl(TTS_B_MEN_1.clip),
        refText: TTS_B_MEN_1.text,
        language: "English",
      }),
  };
}

export const TTS_PROFILES: Record<string, TtsProfile> = {
  deepgram: {
    label: "Deepgram Aura-2",
    secrets: ["DEEPGRAM_API_KEY"],
    accepts: [],
    // The plugin captures the key at import; passing it keeps a Cloud-secret key working.
    create: () =>
      new deepgram.TTS({ model: env("DEEPGRAM_TTS_MODEL") ?? DEFAULT_TTS_MODEL, apiKey: process.env.DEEPGRAM_API_KEY }),
  },
  qwen: {
    label: "Alibaba Qwen-Audio 3.0 TTS Plus",
    secrets: ["DASHSCOPE_API_KEY", "QWEN_WORKSPACE_ID"],
    accepts: [],
    create: () =>
      new QwenTTS({
        apiKey: process.env.DASHSCOPE_API_KEY ?? "",
        workspaceId: process.env.QWEN_WORKSPACE_ID ?? "",
        region: env("QWEN_REGION") ?? "ap-southeast-1",
        // Probed 2026-10-08 (research doc §2.2): `qwen-audio-3.1-tts-plus` does not exist ("Model not
        // exist"); 3.1 flash/next exist but this account gets AccessDenied. 3.0 Plus works, and only
        // with a voice it supports — `longanlingxi` fails on it with engine error 411. 3.0 Flash was
        // tried as its own version on 2026-10-09 and removed: no latency difference on short text.
        model: env("QWEN_TTS_MODEL") ?? "qwen-audio-3.0-tts-plus",
        voice: env("QWEN_TTS_VOICE") ?? "longanhuan_v3.6",
        language: env("QWEN_TTS_LANGUAGE") ?? "en",
      }),
  },
  // `/tts/ws`. The `http` transport (`/tts/stream`) stays in VoiceboxTTS; its profile and version
  // (`voicebox-http`, `words-4.4`) were retired on 2026-10-26 after the device comparison.
  voicebox: voiceboxProfile("ws"),
  // `words-4.4`: the same voice for the worker on the Mac (`tutor-local`), never through the tunnel.
  "voicebox-local": voiceboxProfile("ws", { local: true }),
  // `words-4.5`: the same path as `voicebox-local`, with the voice "Woman 2".
  "voicebox-local-woman-2": voiceboxProfile("ws", {
    local: true,
    voice: { name: "Woman 2", profileId: VOICEBOX_WOMAN_2_PROFILE_ID },
  }),
  // `words-4.7`: TTS-B with the voice "Men 1", one request per sentence. `words-4.8`: the same on the Mac.
  "tts-b-men-1": ttsBMen1("TTS-B Qwen3-TTS (our gateway), \"Men 1\"", TTS_B_URL, "TTS_B_API_KEY"),
  // The same model and voice on the Mac (models.kovalchuk.win); the Cloud worker reaches it too.
  "local-mac-tts-b": ttsBMen1("TTS-B Qwen3-TTS (local Mac), \"Men 1\"", LOCAL_MAC_TTS_URL, "LOCAL_API_KEY"),
};

export function missingSecrets(profile: TtsProfile): string[] {
  return profile.secrets.filter((name) => !process.env[name]);
}

/** A dispatch's `tts` → a profile id: unknown or absent falls back to the default, and says so. */
export function resolveTtsProfile(id: string | undefined): { id: string; profile: TtsProfile; fellBack: boolean } {
  if (id && TTS_PROFILES[id]) return { id, profile: TTS_PROFILES[id]!, fellBack: false };
  return { id: DEFAULT_TTS_PROFILE, profile: TTS_PROFILES[DEFAULT_TTS_PROFILE]!, fellBack: id !== undefined };
}

/** `options` are the learner's `tts.*` values; the profile gets only the keys it `accepts`. */
export function createTtsFor(id: string | undefined, options: ProfileOptions = {}): tts.TTS {
  const { id: resolved, profile } = resolveTtsProfile(id);
  const missing = missingSecrets(profile);
  if (missing.length > 0) {
    throw new Error(`TTS profile "${resolved}" (${profile.label}) needs ${missing.join(", ")} — set it as a worker secret.`);
  }
  const { accepted, ignored } = splitOptions(profile.accepts, options);
  if (ignored.length > 0) console.log(`[worker] TTS profile "${resolved}" ignores options: ${ignored.join(", ")}`);
  return profile.create(accepted);
}

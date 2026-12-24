/** The phone↔worker wire contract for the LiveKit provider: RPC method and text-stream topic
 *  names, payload codecs with size guards, dispatch metadata, and the per-turn ledger shape.
 *
 *  Pure — no LiveKit SDK, no npm package. Both the phone (`apps/mobile/src/lib/transport/livekit.ts`,
 *  Phase 3) and the worker (`services/voice-worker/`) compile against this module; it is the contract
 *  between them, not a client for either. See
 *  docs/2026-09-11-livekit-claude-diy-provider.md §1, §2 Q6, §3.2, §5.2 and
 *  docs/2026-09-20-livekit-spike-task-plan.md Phase 1.
 */
import type { TutorCapabilities } from "./transport";
import type { CustomizationOverrides } from "./customization";

/**
 * The worker's LiveKit agent name. Three things must agree on it byte-for-byte: the worker's
 * `ServerOptions.agentName`, `services/voice-worker/livekit.toml`, and the token route's
 * `RoomAgentDispatch.agentName` (Phase 3). One constant here instead of three hand-typed strings
 * (research doc §10.1). Setting an agent name turns off automatic dispatch, so a room only gets a
 * tutor when the token route asks for one by this name.
 */
export const LIVEKIT_AGENT_NAME = "tutor";

/**
 * The same worker, run on the Mac that also runs Voicebox, registered under its own name. Two
 * workers with one name share the dispatches at random, so the Mac worker gets only the versions
 * that ask for it (`PromptVersion.worker = "local"`), and the LiveKit Cloud worker keeps the rest.
 * The Mac worker sets `LIVEKIT_AGENT_NAME=tutor-local` in its environment.
 * Voice-Agent project: docs/2026-10-27-local-voice-worker-on-mac-research.md.
 */
export const LIVEKIT_LOCAL_AGENT_NAME = "tutor-local";

/** Which worker serves a LiveKit version: the LiveKit Cloud agent, or the worker on the Mac. */
export type TutorWorker = "cloud" | "local";

/** The agent name the token route dispatches to for a version's `worker` (absent = cloud). */
export function livekitAgentName(worker: TutorWorker | undefined): string {
  return worker === "local" ? LIVEKIT_LOCAL_AGENT_NAME : LIVEKIT_AGENT_NAME;
}

/**
 * RPC methods the phone calls on the worker's agent participant.
 *
 * Both map to a `TutorTransportControls` method (`say`, `cancelTurn`) — see the Q6 table. Neither
 * carries a payload large enough to risk the 15 KiB cap on its own; `context()` does, which is why
 * it is a stream topic instead (`LIVEKIT_STREAM` below).
 */
export const LIVEKIT_RPC = {
  SAY: "tutor.say",
  CANCEL_TURN: "tutor.cancel",
} as const;
export type LiveKitRpcMethod = (typeof LIVEKIT_RPC)[keyof typeof LIVEKIT_RPC];

/**
 * Text-stream topics. `CONTEXT` carries `context()` — never RPC, because `formatResumeContext`
 * keeps 20 turns × 400 chars (`./session.ts`) and Cyrillic is 2 bytes/char in UTF-8, so a resume
 * can reach ~16 KB and overflow `RPC_PAYLOAD_MAX_BYTES`. Text streams have no size limit.
 */
export const LIVEKIT_STREAM = {
  CONTEXT: "tutor.context",
  /**
   * **LiveKit's own topic, not ours** — the only name in this module we did not choose. The agents
   * framework publishes committed learner and tutor lines on it, so the phone subscribes rather
   * than the worker forwarding them a second time. Named here so the adapter reads a constant
   * beside the ones it does own, and so the day LiveKit renames it is a one-line change.
   *
   * Segments arrive interim-then-final; only `lk.transcription_final` ones are turns.
   */
  TRANSCRIPTION: "lk.transcription",
} as const;
export type LiveKitStreamTopic = (typeof LIVEKIT_STREAM)[keyof typeof LIVEKIT_STREAM];

/**
 * Lifecycle signals the worker sends, outside the RPC/stream pair above.
 *
 * `READY` answers the race every provider has hit first (Q6): `connected` fires only once the
 * agent participant has joined AND reported ready, whether that is this RPC or a participant
 * attribute — Phase 3 decides which. `ENDING` is what turns a worker crash into `onEnd("error")`:
 * its ABSENCE before the agent leaves the room is the signal, not its presence.
 *
 * `FAILED` is the worker ending a lesson it cannot teach, with the reason as a `TutorWireMessage`
 * — one sentence, already worded for the learner. It exists because one failure is invisible from
 * the phone: a tutor that is connected, listening and thinking, and has no voice
 * (docs/2026-10-02-livekit-silent-tts-on-spent-quota.md). The worker sends it INSTEAD of `ENDING`
 * and then leaves, so a build that predates this method still gets `onEnd("error")` from the
 * absence rule above; it only misses the sentence.
 */
export const LIVEKIT_LIFECYCLE = {
  READY: "tutor.ready",
  ENDING: "tutor.ending",
  FAILED: "tutor.failed",
} as const;

/**
 * The tutor's model is starting, published as an agent participant attribute (`tutor.warmup`) while
 * the worker waits for an LLM that scales to 0 (our own endpoints: 1–5 minutes cold). The worker
 * holds `tutor.ready` until the model answers, so the phone would otherwise see a silent "connecting"
 * for minutes and give up at its ready timeout. Each update is proof the worker is alive: the phone
 * restarts its ready timer on it and shows the progress line. `phase: "ready"` ends it.
 */
export const LIVEKIT_WARMUP_ATTRIBUTE = "tutor.warmup";

export interface TutorWarmup {
  phase: "starting" | "ready";
  /** Seconds since the worker began waiting. */
  elapsedS: number;
  /** How long the worker waits before it gives up and fails the lesson. */
  limitS: number;
}

export function encodeWarmup(warmup: TutorWarmup): string {
  return JSON.stringify(warmup);
}

/** `null` for an absent or malformed attribute, so a build that predates it simply shows nothing. */
export function parseWarmup(raw: string | undefined): TutorWarmup | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<TutorWarmup>;
    if ((v.phase !== "starting" && v.phase !== "ready") || typeof v.elapsedS !== "number" || typeof v.limitS !== "number") {
      return null;
    }
    return { phase: v.phase, elapsedS: v.elapsedS, limitS: v.limitS };
  } catch {
    return null;
  }
}

/** The learner's progress line: "⏳ starting the tutor's model — 1:05 (up to 10:00)". */
export function warmupLine({ elapsedS, limitS }: TutorWarmup): string {
  const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  return `⏳ starting the tutor's model — ${clock(elapsedS)} (up to ${clock(limitS)})`;
}

/**
 * LiveKit RPC payloads are capped at 15 KiB (research doc §2 Q6). This is the routing decision
 * that keeps `context()` off RPC — see `channelForBytes`.
 */
export const RPC_PAYLOAD_MAX_BYTES = 15 * 1024;

export type WireChannel = "rpc" | "stream";

/** Which channel a payload of this exact byte size must travel over. */
export function channelForBytes(byteLength: number): WireChannel {
  return byteLength > RPC_PAYLOAD_MAX_BYTES ? "stream" : "rpc";
}

/**
 * Exact UTF-8 byte length of a string, WITHOUT `TextEncoder` — deliberately, matching
 * `debug/report.ts`'s `sizeOf` precedent for the same reason (this module ships to the phone too,
 * and cannot assume the polyfill). Unlike that cap, this one is not a generous soft bound: routing
 * a 16 KB Cyrillic resume onto RPC because a `.length` proxy under-counted it 2× is exactly the bug
 * this module exists to prevent, so the count here is exact, not approximate.
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.codePointAt(i);
    if (code === undefined) continue;
    if (code > 0xffff) i++; // consumed a low surrogate too
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

/** Which channel this text must travel over, right now, given its actual UTF-8 size. */
export function channelForText(text: string): WireChannel {
  return channelForBytes(utf8ByteLength(text));
}

/** A single text payload sent over an RPC or a stream — `say()`'s kickoff/resume message, or
 *  `context()`'s note. One envelope for both, since both are "some text the worker should act on". */
export interface TutorWireMessage {
  text: string;
}

export function encodeWireMessage(msg: TutorWireMessage): string {
  return JSON.stringify(msg);
}

/** Throws on structurally invalid input — the caller is this repo's own two ends of the wire, not
 *  an untrusted network boundary, so a throw (not a null return) is the right failure mode: a
 *  malformed payload here is a bug in the sender, and the caller should not be able to ignore it. */
export function decodeWireMessage(raw: string): TutorWireMessage {
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as Record<string, unknown>).text !== "string"
  ) {
    throw new Error(`decodeWireMessage: not a TutorWireMessage: ${raw.slice(0, 100)}`);
  }
  return { text: (parsed as { text: string }).text };
}

/**
 * The capability set every LiveKit lesson runs with (research doc §2 Q6's closing paragraph).
 * Exported so a check can instantiate `createFakeTransport({capabilities: LIVEKIT_CAPABILITIES})`
 * and exercise the held-pause cross-product against the exact combination this provider ships,
 * rather than only the generic sweep over every possible combination.
 */
export const LIVEKIT_CAPABILITIES: TutorCapabilities = {
  silenceOutput: true,
  userActivity: false,
  cancelTurn: true,
  responseCorrection: false,
  opensUnprompted: false,
};

/**
 * What the token route puts in LiveKit's dispatch metadata (`RoomAgentDispatch.metadata`), and what
 * the worker reads to build its session — the shape named in research doc §1. The worker is
 * prompt-agnostic and never imports `@tutor/server`, so this is the only place "what a lesson is" crosses
 * from the backend to the worker process.
 *
 * `turnPlan`, `voice` and `grant` are Phase 2/3 concerns (turn-taking presets, TTS choice, the
 * per-lesson MCP write grant — open question 1 in the task plan). Phase 1 is text-only against a
 * fixture, not a real token route, so they are optional here rather than added later as a breaking
 * change.
 */
export interface LiveKitDispatchMetadata {
  conversationId: string;
  version: string;
  /** `config.prompt.replaceAll("{{items_list}}", formatItemsList(items))` — built server-side. */
  instructions: string;
  /**
   * Which LLM the worker runs: a `claude-*` model id, or a key of `LLM_PROFILES` in
   * `services/voice-worker/src/llm-profiles.ts` (a custom endpoint). Unknown = Claude, loudly.
   */
  llm?: string;
  turnPlan?: "patient" | "normal" | "eager";
  voice?: string;
  /**
   * Which TTS the worker speaks with: a key of `TTS_PROFILES` in `services/voice-worker/src/tts-profiles.ts`.
   * Absent = the worker's default (Deepgram Aura-2). The id is a plain string here because the
   * worker owns the registry; a name it does not know falls back to the default, loudly.
   */
  tts?: string;
  /**
   * Which STT the worker listens with: a key of `STT_PROFILES` in `services/voice-worker/src/stt-profiles.ts`.
   * Absent = the worker's default (Deepgram Flux). Same rules as `tts`: an unknown name falls back,
   * loudly.
   */
  stt?: string;
  /**
   * The lesson is delivered in chunks and the worker carries on between them
   * (`services/voice-worker/src/auto-continue.ts`): after a chunk ends naturally and the learner says
   * nothing, it asks the tutor for the next one, until the tutor calls `lesson_complete`. Absent =
   * one long turn, then silence until the learner speaks (words-4.0 / 4.1).
   */
  autoContinue?: boolean;
  /**
   * The learner's customization of this version, grouped by stage then key (`./customization.ts`),
   * already validated against the version's schema by the token route. Every declared field is
   * present, defaults included; absent = a version with no customization. The reserved key `profile`
   * replaces `stt` / `tts`; every other key goes to that stage's profile, which reads the keys it
   * lists in `accepts` and the worker logs the rest as ignored.
   */
  overrides?: CustomizationOverrides;
  /** HMAC grant over `{conversationId, ownerId, exp}` — undesigned (open question 1). Absent in
   *  Phase 1, which skips `add_words_to_collection` entirely rather than exercise the old
   *  `ANONYMOUS` path. */
  grant?: string;
}

/**
 * One record per completed turn (research doc §5.2), built from LiveKit's per-message metrics and
 * the Claude adapter's own usage reporting. Posted in batches during the lesson and in full at the
 * end, to `/api/v2/livekit/session-end` (Phase 3) — this module only names the shape both ends agree
 * on, since the worker never imports the route that stores it.
 */
export interface TurnRecord {
  seq: number;
  /** Same clock as `TranscriptLine.timeInCallSecs`. */
  atSecs: number;
  userText: string;
  /** What Claude generated. */
  agentText: string;
  /** What actually played before any barge-in. */
  agentHeardText: string;
  interrupted: boolean;
  falseInterruptionResumed: boolean;
  // latency, ms
  endOfTurnDelayMs: number;
  transcriptionDelayMs: number;
  llmTtftMs: number;
  ttsTtfbMs: number;
  /** Learner stopped → first tutor audio. */
  e2eLatencyMs: number;
  // learner speech (VAD) and STT; optional because rows stored before 2026-12-22 lack them. -1 = not seen.
  /** VAD: the learner's first speech in this turn started, on the `atSecs` clock. */
  speechStartSecs?: number;
  /** VAD: first speech start → last speech end. */
  speechMs?: number;
  /** First speech start → the first non-empty transcript, interim or final. */
  sttFirstTextMs?: number;
  /** First speech start → the last final transcript. Minus `speechMs` = how long STT lagged the voice. */
  sttFinalMs?: number;
  // Claude
  model: string;
  /** Billed requests thrown away by preemptive generation. */
  preemptiveAttempts: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  toolCalls: string[];
  /** e.g. "llm:400 prefill", "stt:reconnect", "tts:timeout". */
  errors: string[];
}

/** The contract between a tutor session and whatever is carrying the voice. The only thing a second provider must satisfy.
 *  See ../../docs/tutor.md. */
import type { CustomizationValues } from "./customization";
import type { TranscriptLine, TutorItem } from "./session";

/**
 * The services a prompt version may name.
 *
 * Adding one here is deliberately load-bearing in two places at once: `TUTOR_PROVIDERS` in
 * `apps/mobile/src/lib/transport/index.ts` stops compiling until the client can carry it, and
 * `activeVersions()` in `packages/server/src/agent-registry.ts` decides whether the server may offer it
 * at all. A provider can exist on the server before it exists on the phone — `"vapi"` does today, and
 * `"livekit"` since 2026-09-21 — and it is `activeVersions()`, not this union, that keeps such a
 * version out of a learner's picker. See `words-4.0.ts` and
 * docs/2026-09-20-livekit-spike-task-plan.md Phase 1.
 */
export type TutorProviderId = "elevenlabs" | "openai" | "vapi" | "livekit";

export type TutorStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "disconnecting"
  | "error";

export type TutorEndReason = "user" | "agent" | "error";

export interface TutorCapabilities {
  silenceOutput: boolean;
  userActivity: boolean;
  cancelTurn: boolean;
  responseCorrection: boolean;
  /**
   * Does the tutor take the OPENING turn on its own, with nothing sent to prompt it?
   *
   * False on the providers where teaching begins with the kickoff message the session sends the
   * instant it connects — that is the norm here, and the reason `first_message` is empty on both.
   *
   * True on Vapi, where the kickoff has never once arrived: across every call this project has made
   * the first user message in the conversation is the learner's own speech, so the tutor sat waiting
   * and the learner had to open their own lesson by saying "start". Its assistant is provisioned
   * `assistant-speaks-first-with-model-generated-message` instead, which generates the opener from
   * the prompt at call start and needs no message from us.
   *
   * The session reads this to decide whether to send a FRESH kickoff — sending one to a provider
   * that has already opened would start the lesson twice. A RESUME still sends its context and its
   * resume message on every provider: continuing an interrupted lesson is not something a call-start
   * greeting can do, because the transcript it must continue from does not exist yet when the call
   * is created.
   */
  opensUnprompted: boolean;
}

export interface TutorUsage {
  inputTokens: number;
  outputTokens: number;
  inputAudioTokens: number;
  outputAudioTokens: number;
  cachedInputTokens: number;
}

export interface TutorStartRequest {
  lessonId: string;
  items: TutorItem[];
  version: string | null;
  /**
   * The learner's saved customization of `version`, by field key (`./customization.ts`). Only the
   * LiveKit adapter sends it today; the server validates it, so a stale value is harmless.
   */
  options?: CustomizationValues;
}

export interface TutorSessionDescriptor {
  conversationId: string;
  version: string;
}

/**
 * What the id a transport reports through `onTransportId` actually IS.
 *
 * The two are not comparable, and conflating them is a bug this repo has already paid for: the
 * session's mismatch tripwire fired on every OpenAI lesson, because it compared a provider handle
 * against a row key we minted ourselves.
 */
export type TutorTransportIdKind =
  /**
   * The provider MINTED the row key, and this is it. `onIdentified` reported the same id, so the
   * two must agree for the life of the session — ElevenLabs derives it from the LiveKit room name
   * and falls back to `room_<timestamp>` when that name is empty. A divergence is the tripwire
   * firing, and the day it fires is the day it matters that both ids were written down.
   */
  | "row-key"
  /**
   * The provider's OWN handle for the call, in the provider's own namespace — OpenAI's
   * `rtc_...` call id, which has nothing to do with the uuid the token route minted. Evidence for
   * the operator page and the handle a server-side sideband would need; never a comparison.
   */
  | "provider-handle";

export interface TutorTransportEvents {
  onStatus(status: TutorStatus): void;
  onTurn(line: TranscriptLine): void;
  /**
   * The line being spoken right now, growing as it plays; `null` clears it. For display only and
   * never stored: the committed line still arrives through `onTurn`. Optional because only an
   * adapter whose SDK streams the text while it plays can report it (LiveKit, report `afbb6cf3`).
   */
  onPartial?(role: TranscriptLine["role"], text: string | null): void;
  /**
   * A line about a slow start, shown while connecting (LiveKit: the tutor's model waking up,
   * `LIVEKIT_WARMUP_ATTRIBUTE`); `null` clears it. Optional: only an adapter that can know why a
   * start is slow reports it.
   */
  onProgress?(message: string | null): void;
  onTurnCorrected(previous: string, corrected: string): void;
  onEnd(reason: TutorEndReason): void;
  onError(message: string): void;
  onTransportId(id: string, kind: TutorTransportIdKind): void;
  onUsage(usage: TutorUsage): void;
}

export interface TutorTransportState {
  status: TutorStatus;
  isSpeaking: boolean;
  isMuted: boolean;
}

export interface TutorTransportControls {
  readonly capabilities: TutorCapabilities;

  start(
    request: TutorStartRequest,
    onIdentified: (descriptor: TutorSessionDescriptor) => Promise<void> | void,
  ): Promise<void>;
  end(): void;

  say(text: string): void;
  context(text: string): void;
  cancelTurn(): void;
  keepAlive(): void;

  setMicMuted(muted: boolean): void;
  setOutputSilenced(silenced: boolean): boolean;
}

export interface TutorTransport {
  state: TutorTransportState;
  controls: TutorTransportControls;
}

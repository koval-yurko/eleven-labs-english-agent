/**
 * The worker entrypoint: Deepgram Flux STT → our Claude adapter → ElevenLabs Flash TTS, with the
 * turn-taking plan from dispatch metadata and a per-turn ledger. Driven by `lk agent console`
 * (voice, laptop mic) or `lk agent console --text` (research doc §4 L3), and by `lk agent dev`
 * once a room dispatches it.
 *
 * The VAD and the turn detector are the session's own defaults. With LiveKit credentials the
 * detector runs on LiveKit Inference. Without them it falls back to the local `v1-mini` model,
 * which is enough for `console` but is NOT what Phase 4 measures.
 *
 * The worker is prompt-agnostic (research doc §1): it never imports `@tutor/server`, so it has no
 * lesson to teach until something hands it dispatch metadata. In production that is the token
 * route's `RoomAgentDispatch.metadata` (Phase 3, not built yet). Until then, `loadDispatchMetadata`
 * below reads a fixture — see its own docblock for how to generate one from the real prompt.
 */
import "./env.ts";

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { ReadableStream } from "node:stream/web";
import { fileURLToPath } from "node:url";
import { cli, defineAgent, ServerOptions, voice, type JobContext, type stt, type tts } from "@livekit/agents";
import { ParticipantKind } from "@livekit/rtc-node";
import {
  HELD_RESUME_PREFIX,
  HIDDEN_KICKOFF_MESSAGES,
  KICKOFF_MESSAGE,
  PAUSE_CONTEXT,
  type TranscriptLine,
} from "@tutor/shared/tutor/session";
import {
  LIVEKIT_AGENT_NAME,
  LIVEKIT_LIFECYCLE,
  LIVEKIT_RPC,
  LIVEKIT_STREAM,
  LIVEKIT_WARMUP_ATTRIBUTE,
  decodeWireMessage,
  encodeWarmup,
  encodeWireMessage,
  type LiveKitDispatchMetadata,
  type TurnRecord,
} from "@tutor/shared/tutor/livekit-wire";
import { Waker, wakerOf } from "@tutor/llm/wake";

import type { AutoContinue } from "./auto-continue.ts";
import { wireAutoContinue } from "./auto-continue-wiring.ts";
import { Backend, LEDGER_BATCH_SIZE } from "./backend.ts";
import { createLlmFor, resolveLlmProfile } from "@tutor/llm/llm-profiles";
import { createSttFor, resolveSttProfile } from "./stt-profiles.ts";
import { ListenSTT } from "./listen-stt.ts";
import { TurnGuard } from "./turn-guard.ts";
import { QwenTTS } from "./qwen-tts.ts";
import { createTtsFor, resolveTtsProfile } from "./tts-profiles.ts";
import { TtsBTTS } from "./tts-b.ts";
import { sessionVoice } from "./overrides.ts";
import { VoiceboxTTS } from "./voicebox-tts.ts";
import { lessonCompleteTool } from "./lesson-complete-tool.ts";
import { saveWordsTool } from "./save-words-tool.ts";
import { isSilent, tapSpeech, type SpeechOutcome } from "./speech-watch.ts";
import { TurnLedger } from "./turn-ledger.ts";
import { DEFAULT_TURN_PLAN, turnHandlingFor } from "./turn-plans.ts";

/**
 * A lesson to run when nothing real dispatched one — every field here is fake and none of it ships.
 * The Phase 1 manual walkthrough is supposed to run against the REAL prompt (task plan: "fed the
 * real prompt and a real item list shaped like dispatch metadata"), which this is not: it exists so
 * `tsx src/agent.ts dev` has something to say before you've generated a real fixture.
 *
 * To test against the real `words-4.0` prompt instead, from `packages/server/`:
 *   pnpm dispatch:fixture > ../../services/voice-worker/.local/dispatch.json
 * then run the worker with `DISPATCH_METADATA_FILE=.local/dispatch.json`. See
 * `packages/server/scripts/livekit-dispatch-fixture.ts` for what it builds and why it has to live
 * there (only `@tutor/server` holds the prompt registry, and the worker never depends on it).
 */
const DEV_FALLBACK_METADATA: LiveKitDispatchMetadata = {
  conversationId: "dev-console",
  version: "dev-fixture",
  instructions:
    "You are testing a new voice pipeline, not teaching a real lesson. Greet the tester in one " +
    "sentence, mention that this is the LiveKit spike's Phase 1 fallback fixture (not the real " +
    "words-4.0 prompt), then ask what they'd like to try — a pause, a Russian phrase, or a normal " +
    "back-and-forth. Keep every reply to two or three sentences.",
};

/**
 * Was this job DISPATCHED for a real lesson, or is it a console run against a fixture?
 *
 * The distinction decides who opens the lesson. A dispatched job has a phone in the room whose
 * session sends the kickoff itself; a console run has nobody, so the worker must. Read from the
 * job's own metadata rather than from who is in the room, because participants arrive on their own
 * schedule and "is anyone here yet" is a race where this is a fact.
 */
function isDispatched(jobMetadata: string): boolean {
  return jobMetadata.length > 0;
}

function loadDispatchMetadata(jobMetadata: string): LiveKitDispatchMetadata {
  if (jobMetadata) return JSON.parse(jobMetadata) as LiveKitDispatchMetadata;
  const fixturePath = process.env.DISPATCH_METADATA_FILE;
  if (fixturePath) return JSON.parse(readFileSync(fixturePath, "utf8")) as LiveKitDispatchMetadata;
  return DEV_FALLBACK_METADATA;
}

/**
 * Phase 2's ledger sink: one JSON line per turn in `.local/ledger/<conversationId>.jsonl`
 * (gitignored), plus a one-line summary on stdout. Phase 3 replaces this with batched POSTs to
 * `/api/v2/livekit/session-end`. The record shape stays the same.
 */
function ledgerSink(conversationId: string): (record: TurnRecord) => void {
  const dir = fileURLToPath(new URL("../.local/ledger/", import.meta.url));
  mkdirSync(dir, { recursive: true });
  const file = `${dir}${conversationId}.jsonl`;
  return (record) => {
    appendFileSync(file, `${JSON.stringify(record)}\n`);
    console.log(
      `[ledger] #${record.seq} e2e=${record.e2eLatencyMs}ms eot=${record.endOfTurnDelayMs}ms ` +
        `speech=${record.speechMs}ms sttFirst=${record.sttFirstTextMs}ms sttFinal=${record.sttFinalMs}ms ` +
        `ttft=${record.llmTtftMs}ms ttfb=${record.ttsTtfbMs}ms in=${record.inputTokens} ` +
        `cacheRead=${record.cacheReadTokens} cacheWrite=${record.cacheWriteTokens} out=${record.outputTokens}` +
        (record.preemptiveAttempts ? ` preemptive=${record.preemptiveAttempts}` : "") +
        (record.interrupted ? " interrupted" : "") +
        (record.errors.length ? ` errors=${record.errors.join(",")}` : ""),
    );
  };
}

/**
 * How many replies in a row may come back from the voice with nothing in them before the lesson is
 * ended WITHOUT the account confirming it is out of credits. One is not enough to be sure — a
 * provider hiccup on a single request is survivable, and the next reply is spoken normally. Two in
 * a row is a learner who has now talked into silence twice.
 */
const SILENT_REPLIES_BEFORE_FAILING = 2;

/**
 * Output cap for one chunk of a chunked lesson: ~300 words, ~100 s of speech. Chunks run 135–240 words,
 * so only a runaway turn reaches it.
 */
const CHUNK_MAX_TOKENS = 640;

/** Between the last word of a finished lesson and closing the room. */
const LESSON_END_GRACE_MS = 1500;
/** How often the `tutor.warmup` attribute is refreshed while the LLM starts; each refresh keeps the phone waiting. */
const WARMUP_TICK_MS = 5000;
/** A model that answers within this needs no progress line at all. */
const WARMUP_SHOW_AFTER_MS = 1500;
const MODEL_DID_NOT_START_MESSAGE = "The tutor's model did not start in time. Please try again in a minute.";

/** The sentence when the voice is failing and the account does not say why. */
const NO_VOICE_MESSAGE =
  "The tutor's voice service returned no audio, so the lesson was stopped. This is a problem with the tutor service, not with this phone or your microphone.";

/**
 * The tutor, with its TTS node watched: text in, audio out, and a report when a reply that had
 * something to say produced no audio (`speech-watch.ts`). Everything else is the framework's own
 * default node — this adds a tap on either side of it and changes nothing about the audio.
 *
 * With an STT whose finals come late (STT-B), a committed turn first waits for the learner's speech
 * that has no final yet, and takes that text into the same message (`turn-guard.ts`).
 */
class TutorAgent extends voice.Agent {
  readonly #onSpeech: (outcome: SpeechOutcome) => void;
  /** Set when the STT is STT-B; see `turn-guard.ts`. */
  turnGuard?: TurnGuard;

  constructor(
    options: ConstructorParameters<typeof voice.Agent>[0],
    onSpeech: (outcome: SpeechOutcome) => void,
  ) {
    super(options);
    this.#onSpeech = onSpeech;
  }

  override async ttsNode(...[text, modelSettings]: Parameters<voice.Agent["ttsNode"]>) {
    const tap = tapSpeech(this.#onSpeech);
    const audio = await voice.Agent.default.ttsNode(this, tap.text(text), modelSettings);
    return audio ? ReadableStream.from(tap.audio(audio)) : null;
  }

  override async onUserTurnCompleted(...[, newMessage]: Parameters<voice.Agent["onUserTurnCompleted"]>) {
    if (!this.turnGuard) return;
    const { text } = await this.turnGuard.complete();
    if (text) newMessage.content = [`${newMessage.textContent ?? ""} ${text}`.trim()];
  }
}

export default defineAgent({
  entry: async (ctx: JobContext) => {
    await ctx.connect();
    const metadata = loadDispatchMetadata(ctx.job.metadata);
    const dispatched = isDispatched(ctx.job.metadata);
    // The hooks reach `ledger` and `autoContinue` only once a reply streams, after both exist.
    const tutorLlm = createLlmFor(metadata.llm, {
      onCompletion: (id, text, info) => {
        ledger.completion(id, text);
        autoContinue?.turnWritten(text, info.toolCalls);
      },
      maxTokens: metadata.autoContinue ? CHUNK_MAX_TOKENS : undefined,
    });
    const model = tutorLlm.model;
    // The learner's customization of the version, if any: per stage, a profile and its options.
    const voiceChoice = sessionVoice(metadata);
    const ttsProfile = resolveTtsProfile(voiceChoice.tts.profile);
    const sttProfile = resolveSttProfile(voiceChoice.stt.profile);
    const startedAtMs = Date.now();

    /**
     * Null in a console run, which is the whole difference between "a lesson" and "a walkthrough":
     * no grant and no `API_BASE_URL` means nothing is written to the backend, the ledger stays in
     * `.local/`, and the tutor is not given a tool that could not work anyway.
     */
    const backend = Backend.from(metadata.grant);
    const transcript: TranscriptLine[] = [];
    const pendingTurns: TurnRecord[] = [];
    const localLedger = ledgerSink(metadata.conversationId);

    const ledger = new TurnLedger({
      model,
      startedAtMs,
      onRecord: (record) => {
        localLedger(record);
        if (!backend) return;
        pendingTurns.push(record);
        if (pendingTurns.length >= LEDGER_BATCH_SIZE) {
          // Fire and forget, and the array is drained BEFORE the await so a turn recorded while
          // this is in flight joins the next batch rather than this one twice.
          void backend.postLedgerBatch(pendingTurns.splice(0, pendingTurns.length));
        }
      },
    });

    /**
     * Ending a lesson the worker cannot teach, and saying why.
     *
     * `tutor.failed` carries the sentence; the worker then leaves WITHOUT `tutor.ending`, so the
     * phone files this as a dropped lesson the learner can resume rather than as a goodbye. A build
     * that has never heard of `tutor.failed` rejects the RPC and still gets the drop.
     */
    let failed = false;
    const failLesson = async (sentence: string): Promise<void> => {
      if (failed) return;
      failed = true;
      console.error(`[worker] ending lesson ${metadata.conversationId}: ${sentence}`);
      const learners = [...ctx.room.remoteParticipants.values()].filter(
        (p) => p.kind !== ParticipantKind.AGENT,
      );
      await Promise.all(
        learners.map((p) =>
          ctx.room.localParticipant
            ?.performRpc({
              destinationIdentity: p.identity,
              method: LIVEKIT_LIFECYCLE.FAILED,
              payload: encodeWireMessage({ text: sentence }),
            })
            .catch((e: unknown) => console.error(`[worker] tutor.failed → ${String(e)}`)),
        ),
      );
      ctx.shutdown("the tutor's voice failed");
    };

    /**
     * The tutor said its goodbye and called `lesson_complete`: end the lesson the normal way. The
     * shutdown callback below sends `tutor.ending` (the phone then shows the lesson as ended and
     * saves it) and posts the session to the backend. A beat first, so the last word is not clipped
     * by the room closing.
     */
    const endLesson = (): void => {
      console.log("[worker] lesson complete: ending the session after the goodbye");
      setTimeout(() => ctx.shutdown("the lesson is complete"), LESSON_END_GRACE_MS);
    };

    /** A reply that failed to become audio: the lesson goes on until it happens repeatedly. */
    let silentReplies = 0;
    const speechFailed = (): void => {
      silentReplies += 1;
      if (silentReplies >= SILENT_REPLIES_BEFORE_FAILING) void failLesson(NO_VOICE_MESSAGE);
    };

    /**
     * A chunked lesson (`metadata.autoContinue`): after a chunk plays to its end and the learner is
     * silent, ask for the next one. Built before the agent because the agent's `lesson_complete` tool
     * reaches it, and wired to the session below, once the session exists.
     */
    let autoContinue: AutoContinue | null = null;

    const agent = new TutorAgent(
      {
        instructions: metadata.instructions,
        llm: tutorLlm,
        tools: {
          ...(backend ? { add_words_to_collection: saveWordsTool(backend) } : {}),
          ...(metadata.autoContinue ? { lesson_complete: lessonCompleteTool({
              onComplete: () => autoContinue?.complete(),
              onFinished: endLesson,
            }, { toolFirst: resolveLlmProfile(metadata.llm).profile.endLessonToolFirst }) } : {}),
        },
      },
      (outcome) => {
        if (!isSilent(outcome)) {
          silentReplies = 0;
          return;
        }
        console.error(
          `[worker] TTS returned no audio for ${outcome.speakableChars} speakable characters`,
        );
        ledger.error("tts:silent");
        speechFailed();
      },
    );
    /**
     * A profile this worker cannot build (a missing secret, reports `41ef74cd`/`7bef0c31`: the Mac
     * worker had no LOCAL_API_KEY) ends the lesson with the reason. A throw here crashed the job, and
     * the phone saw only "tutor left without ending the lesson".
     */
    let voiceTts: tts.TTS;
    let voiceStt: stt.STT;
    try {
      voiceTts = createTtsFor(voiceChoice.tts.profile, voiceChoice.tts.options);
      voiceStt = createSttFor(voiceChoice.stt.profile, voiceChoice.stt.options);
    } catch (e) {
      await failLesson(`The tutor could not start: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    // Open the socket the first reply will use now, while the room is still being set up.
    if (voiceTts instanceof QwenTTS) {
      voiceTts.warm();
      voiceTts.onAnomaly = (code) => ledger.error(code);
    }
    // Load the Voicebox model now: a cold one takes ~35 s, which the first reply would otherwise pay.
    if (voiceTts instanceof VoiceboxTTS) voiceTts.warm();
    // Start TTS-B now, at the same time as the LLM: each container takes minutes to start (report §11).
    if (voiceTts instanceof TtsBTTS) void voiceTts.wake();
    // STT-B finals come seconds late: one utterance must stay one turn (docs/2026-12-26-one-question-three-turns.md).
    const turnGuard = voiceStt instanceof ListenSTT ? new TurnGuard() : undefined;
    if (turnGuard) {
      (voiceStt as ListenSTT).guard = turnGuard;
      agent.turnGuard = turnGuard;
    }
    const session = new voice.AgentSession({
      // A Voicebox STT loads its model in `prewarm()`, which the session calls when the agent starts.
      stt: voiceStt,
      tts: voiceTts,
      turnHandling: turnHandlingFor(metadata.turnPlan, sttProfile.profile.finalLagMs),
    });

    // The SDK publishes the learner's captions from the finals it sees; an absorbed one it never sees.
    if (turnGuard) {
      turnGuard.onAbsorbed = (transcript) => {
        session.emit(voice.AgentSessionEventTypes.UserInputTranscribed, {
          type: "user_input_transcribed",
          transcript,
          isFinal: true,
          itemId: null,
          speakerId: null,
          language: null,
          createdAt: Date.now(),
        });
      };
    }
    if (metadata.autoContinue) autoContinue = wireAutoContinue(session, agent);
    session.on(voice.AgentSessionEventTypes.MetricsCollected, ({ metrics }) => {
      if (metrics.type !== "llm_metrics") return;
      ledger.llmCall({
        requestId: metrics.requestId,
        cancelled: metrics.cancelled,
        ttftMs: metrics.ttftMs,
        promptTokens: metrics.promptTokens,
        promptCachedTokens: metrics.promptCachedTokens,
        cacheCreationTokens: metrics.cacheCreationTokens,
        completionTokens: metrics.completionTokens,
        model: metrics.metadata?.modelName,
      });
    });
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, ({ item }) => {
      if (item.type !== "message" || (item.role !== "user" && item.role !== "assistant")) return;
      const text = item.textContent ?? "";
      ledger.message({
        role: item.role,
        text,
        interrupted: item.interrupted,
        createdAtMs: item.createdAt,
        metrics: item.metrics,
      });
      /**
       * The transcript the session-end route stores. Built from the same committed items the ledger
       * sees, so the two cannot disagree about what was said — and `timeInCallSecs` uses the ledger's
       * own clock, which is what makes a stored line line up with the turn that produced it.
       */
      if (text && !(item.role === "user" && HIDDEN_KICKOFF_MESSAGES.includes(text))) {
        transcript.push({
          role: item.role === "assistant" ? "agent" : "user",
          text,
          timeInCallSecs: Math.round((item.createdAt - startedAtMs) / 1000),
        });
      }
    });
    session.on(voice.AgentSessionEventTypes.FunctionToolsExecuted, ({ functionCalls }) => {
      ledger.toolsExecuted(functionCalls.map((c) => c.name));
    });
    // A live timeline on the lesson clock: VAD, STT and the agent's state. Never the learner's words.
    const at = (ms: number) => `${((ms - startedAtMs) / 1000).toFixed(2)}s`;
    session.on(voice.AgentSessionEventTypes.UserStateChanged, ({ newState, createdAt }) => {
      ledger.userSpeech(newState === "speaking", createdAt);
      turnGuard?.userSpeech(newState === "speaking", createdAt);
      if (voiceStt instanceof ListenSTT) voiceStt.userSpeech(newState === "speaking");
      console.log(`[timeline] ${at(createdAt)} user ${newState}`);
    });
    session.on(voice.AgentSessionEventTypes.UserInputTranscribed, ({ transcript, isFinal, createdAt }) => {
      if (!transcript.trim()) return;
      ledger.transcript(isFinal, createdAt);
      if (isFinal) console.log(`[timeline] ${at(createdAt)} stt final (${transcript.length} chars)`);
    });
    session.on(voice.AgentSessionEventTypes.AgentStateChanged, ({ newState, createdAt }) => {
      console.log(`[timeline] ${at(createdAt)} agent ${newState}`);
    });
    session.on(voice.AgentSessionEventTypes.AgentFalseInterruption, ({ resumed }) => {
      ledger.falseInterruption(resumed);
    });
    session.on(voice.AgentSessionEventTypes.Error, ({ error }) => {
      // The interruption detector's error IS the Error; every other kind wraps one in `.error`.
      const cause = error instanceof Error ? error : error.error;
      ledger.error(`${error.type.replace(/_error$/, "")}:${cause.name}${error.recoverable ? "" : " (fatal)"}`);
      // The ledger keeps the class only; the message is what says WHY (report b6184945's Qwen
      // failure was a bare "Error (fatal)" with nothing to act on).
      console.error(`[worker] ${error.type}${error.recoverable ? "" : " (fatal)"}: ${cause.message.slice(0, 500)}`);
      // The loud twin of a silent reply: the voice refused outright. Same consequence for the
      // learner, so the same count — and sooner than the framework's own four strikes.
      if (error.type === "tts_error" && !error.recoverable) speechFailed();
    });

    /**
     * The phone's controls, registered BEFORE the session starts.
     *
     * `say` and `cancelTurn` arrive as RPC; `context` cannot, because a 20-turn Cyrillic resume
     * lands on the 15 KiB RPC ceiling (research doc §2 Q6), so it arrives as a text stream. The
     * names come from the wire contract — three processes have to agree on them.
     */
    ctx.room.localParticipant?.registerRpcMethod(LIVEKIT_RPC.SAY, async (data) => {
      const { text } = decodeWireMessage(data.payload);
      session.generateReply({ userInput: text });
      return "";
    });
    ctx.room.localParticipant?.registerRpcMethod(LIVEKIT_RPC.CANCEL_TURN, async () => {
      autoContinue?.cancelled();
      session.interrupt();
      return "";
    });
    ctx.room.registerTextStreamHandler(LIVEKIT_STREAM.CONTEXT, (reader) => {
      void (async () => {
        const text = (await reader.readAll()).trim();
        if (!text) return;
        // The phone's pause and release arrive as context notes (`planHold` / `planRelease`). The
        // tutor is told to keep quiet; the controller must also stop asking it to speak, and a reply
        // already being written for a muted phone is dropped.
        if (text === PAUSE_CONTEXT) {
          autoContinue?.hold();
          if (autoContinue) void session.interrupt();
        } else if (text.startsWith(HELD_RESUME_PREFIX)) {
          autoContinue?.release();
        }
        /**
         * Added as a `system` item, which the request builder turns into a `[lesson app] …`
         * USER-role marker rather than a system directive (`@tutor/llm/claude-request`). And no reply is
         * generated: a context note tells the tutor what happened, it does not ask it to speak.
         */
        const chatCtx = agent.chatCtx.copy();
        chatCtx.addMessage({ role: "system", content: text });
        await agent.updateChatCtx(chatCtx);
      })();
    });

    /**
     * An LLM, STT or TTS that scales to 0 (our own endpoints) can take minutes to start, and a lesson on
     * several of them wakes them at the same time (docs/2026-12-02-livekit-own-llm-stt-tts-endpoints.md
     * §11). The session starts only after all of them are awake: a started session already hears the
     * learner, and a turn on a cold TTS plays as silence while auto-continue moves the lesson on
     * (2026-12-11: STT-B awake at 28 s, TTS-B at 248 s, the whole lesson silent). `tutor.ready` waits too,
     * because the phone sends its kickoff the moment it sees ready. Meanwhile `tutor.warmup` tells the phone how
     * long it has waited: each refresh restarts the phone's ready timer and updates its progress line.
     * A model that never starts ends the lesson with a sentence instead of leaving the phone connecting.
     */
    const wakers = [wakerOf(tutorLlm), wakerOf(voiceStt)].filter((w): w is Waker => w !== undefined);
    const sleepers = wakers.map((w) => ({ name: w.opts.name, wake: () => w.wake(), limitMs: w.limitMs }));
    if (voiceTts instanceof TtsBTTS) sleepers.push({ name: "tts-b", wake: () => voiceTts.wake(), limitMs: voiceTts.wakeLimitMs });
    if (sleepers.length > 0) {
      const wakeLimitMs = Math.max(...sleepers.map((s) => s.limitMs));
      const t0 = Date.now();
      let shown = false;
      const publish = (phase: "starting" | "ready") => {
        shown = true;
        const warmup = { phase, elapsedS: Math.round((Date.now() - t0) / 1000), limitS: Math.round(wakeLimitMs / 1000) };
        return ctx.room.localParticipant
          ?.setAttributes({ [LIVEKIT_WARMUP_ATTRIBUTE]: encodeWarmup(warmup) })
          .catch((e: unknown) => console.error(`[worker] tutor.warmup → ${String(e)}`));
      };
      const first = setTimeout(() => void publish("starting"), WARMUP_SHOW_AFTER_MS);
      const ticker = setInterval(() => void publish("starting"), WARMUP_TICK_MS);
      const awake = await Promise.all(sleepers.map((s) => s.wake())).finally(() => {
        clearTimeout(first);
        clearInterval(ticker);
      });
      console.log(`[worker] models ${awake.every(Boolean) ? "awake" : "did not start"} after ${Date.now() - t0}ms (${sleepers.map((s, i) => `${s.name}: ${awake[i]}`).join(", ")})`);
      if (shown) await publish("ready");
      if (!awake.every(Boolean)) {
        await failLesson(MODEL_DID_NOT_START_MESSAGE);
        return;
      }
      // An endpoint that asks for it is kept up while the lesson is open (it scales to 0 after ~5 min idle).
      const keepAlive = new AbortController();
      for (const w of wakers) w.keepAlive(keepAlive.signal);
      ctx.addShutdownCallback(async () => keepAlive.abort());
    }

    await session.start({ agent, room: ctx.room });
    console.log(
      `[worker] lesson ${metadata.conversationId} (${metadata.version}) on ${model}, ` +
        `stt ${sttProfile.id}${sttProfile.fellBack ? ` (unknown "${voiceChoice.stt.profile}", default used)` : ""}, ` +
        `tts ${ttsProfile.id}${ttsProfile.fellBack ? ` (unknown "${voiceChoice.tts.profile}", default used)` : ""}, ` +
        (voiceChoice.applied.length > 0 ? `options ${voiceChoice.applied.join(" ")}, ` : "") +
        `turn plan ${metadata.turnPlan ?? `${DEFAULT_TURN_PLAN} (default)`}` +
        (backend ? "" : " — no grant, writing nothing back"),
    );

    /**
     * `tutor.ready`, and the lesson does not exist for the phone until this lands: its adapter
     * announces `connected` from this RPC and from nothing else, because a room can be connected
     * with no tutor in it. Sent to whoever is in the room that is not another agent.
     */
    const listeners = [...ctx.room.remoteParticipants.values()].filter(
      (p) => p.kind !== ParticipantKind.AGENT,
    );
    for (const p of listeners) {
      void ctx.room.localParticipant
        ?.performRpc({ destinationIdentity: p.identity, method: LIVEKIT_LIFECYCLE.READY, payload: "" })
        .catch((e: unknown) => console.error(`[worker] tutor.ready → ${String(e)}`));
    }

    /**
     * **The worker opens the lesson only when nobody else will.** A dispatched lesson has a phone
     * in it, and that phone's session sends the kickoff itself the instant it sees `connected`
     * (`opensUnprompted: false`). Doing it here as well would start the lesson twice — two opening
     * monologues over each other. A console run has no phone, so this is the only kickoff there is.
     */
    if (!dispatched) session.generateReply({ userInput: KICKOFF_MESSAGE });

    /**
     * The final write, and the signal that separates a goodbye from a crash. `tutor.ending` is what
     * tells the phone this was a clean end: its ABSENCE before the agent leaves is what the adapter
     * reads as `onEnd("error")`, so it must be sent before the room is left, never after.
     */
    ctx.addShutdownCallback(async () => {
      // First: the RPCs below can take seconds, and a chunk asked for meanwhile throws on a closing session.
      autoContinue?.dispose();
      // A failed lesson has already said so (`tutor.failed`); `tutor.ending` would turn it into a
      // clean goodbye on the phone.
      for (const p of failed ? [] : listeners) {
        await ctx.room.localParticipant
          ?.performRpc({
            destinationIdentity: p.identity,
            method: LIVEKIT_LIFECYCLE.ENDING,
            payload: "",
          })
          .catch(() => {
            // The phone may already be gone — that is the learner hanging up, not a failure.
          });
      }
      if (voiceTts instanceof QwenTTS) voiceTts.pool.closeAll();
      // Before the final post, so a turn that never closed travels with it.
      ledger.flush(Date.now());
      if (!backend) return;
      await backend.postSessionEnd({
        turns: pendingTurns.splice(0, pendingTurns.length),
        lines: transcript,
        version: metadata.version,
        durationSecs: Math.round((Date.now() - startedAtMs) / 1000),
      });
    });
  },
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // The Mac worker sets LIVEKIT_AGENT_NAME=tutor-local (LIVEKIT_LOCAL_AGENT_NAME); the Cloud worker sets nothing.
  const agentName = process.env.LIVEKIT_AGENT_NAME?.trim() || LIVEKIT_AGENT_NAME;
  cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url), agentName }));
}

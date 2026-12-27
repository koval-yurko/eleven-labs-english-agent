/**
 * STT-B (Whisper large-v3-turbo behind our gateway) as a streaming LiveKit `stt.STT` over
 * `WS /v1/listen`, a Deepgram-style protocol. The API:
 * https://storage.googleapis.com/custom-models-inference-ui/api/stt-b-whisper-turbo-fastapi.json.
 *
 * Why not `@livekit/agents-plugin-deepgram` with a `baseUrl`: it reads `metadata.request_id` from every
 * `Results`, which STT-B does not send, so its stream fails on the first transcript.
 *
 * The protocol: the key as `x-api-key` on the upgrade; `{"type":"Status","state":"ready"}` once the
 * models are loaded; then binary 16 kHz mono PCM16 in, `Results` out — a partial (`is_final: false`)
 * about every 1 s, then the final that replaces it, after a pause (the server endpoints on its own,
 * so the Node "no flush at end of speech" problem does not apply) or after 12 s of speech. A framework
 * flush goes out as `Finalize`; the end of input as `CloseStream`. They map to START_OF_SPEECH,
 * INTERIM_TRANSCRIPT, FINAL_TRANSCRIPT and END_OF_SPEECH (after each final, as Voicebox STT does per segment).
 *
 * The connection: a cold container holds the upgrade (up to 280 s, then HTTP 429), and close 1013
 * means the models still load; both connect again, until the wake-up limit. The gateway closes every
 * socket at 3600 s, after a `Reconnect` message: the stream then opens a new one and goes on. Audio
 * that arrives while a socket connects is held (up to 30 s) and sent first once it is ready. An open
 * socket keeps the GPU busy, so no keep-alive.
 *
 * Logs `[stt-b …]` lines: timing and counts, never the learner's words. Each final, and the first
 * partial of a segment, logs its audio window (seconds since the stream's first frame) and its lag
 * (how long after that audio ended it arrived).
 *
 * With a `guard` (`turn-guard.ts`), every final is asked about before it reaches the framework: a
 * final with no learner speech is dropped, and one the guard absorbs into a waiting turn is not
 * sent either. Either way the segment still ends with END_OF_SPEECH if it was opened.
 */
import { randomUUID } from "node:crypto";
import { APIConnectionError, APIStatusError, type APIConnectOptions, type AudioBuffer, stt } from "@livekit/agents";
import type { AudioFrame } from "@livekit/rtc-node";
import { sleep, Waker, WAKE_LIMIT_MS } from "@tutor/llm/wake";
import WebSocket from "ws";
import type { AudioWindow, TurnGuard } from "./turn-guard.ts";

const SAMPLE_RATE = 16000;
/** How long one connection attempt may wait for `Status ready` (the gateway itself gives up at 280 s). */
const READY_TIMEOUT_MS = 300_000;
/** The most audio held while no socket is ready (30 s of 16 kHz PCM16); older audio is dropped. */
const MAX_PENDING_BYTES = 30 * SAMPLE_RATE * 2;

export interface ListenSttOptions {
  /** The gateway root with the platform, e.g. `https://…gateway.dev/modal`. */
  baseUrl: string;
  /** Sent as `x-api-key`. */
  apiKey: string;
  /** The model name for logs and metrics; the gateway serves one model. */
  model: string;
  /** A Whisper code (`en`), or absent for auto-detect (`multi`). */
  language?: string;
  /** How long a connection may wait for a starting container, and the wake-up limit. Default 10 min. */
  limitMs?: number;
}

export interface ListenResults {
  type?: string;
  state?: string;
  is_final?: boolean;
  start?: number;
  duration?: number;
  channel?: { alternatives?: { transcript?: string; language?: string; confidence?: number }[] };
  /** True on the final that answers a `Finalize`. */
  from_finalize?: boolean;
}

/**
 * After the session VAD reports the end of the learner's speech, wait this long before `Finalize`; new
 * speech cancels it. The VAD has already waited its own silence window (~550 ms) by then.
 */
export const FINALIZE_AFTER_SILENCE_MS = 200;

function parse(data: WebSocket.RawData): ListenResults {
  try {
    return JSON.parse(data.toString()) as ListenResults;
  } catch {
    return {};
  }
}

/** Mono 16-bit PCM as the bytes the server reads. The base class already resampled to 16 kHz. */
function pcmBytes(frame: AudioFrame): Buffer {
  if (frame.channels === 1) return Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
  const mono = new Int16Array(frame.samplesPerChannel);
  for (let i = 0; i < frame.samplesPerChannel; i += 1) {
    let sum = 0;
    for (let c = 0; c < frame.channels; c += 1) sum += frame.data[i * frame.channels + c]!;
    mono[i] = Math.round(sum / frame.channels);
  }
  return Buffer.from(mono.buffer);
}

/** A connection that failed in a way a new attempt can fix: a starting container, a drop. */
class Retry extends Error {
  constructor(
    message: string,
    readonly waitS: number,
  ) {
    super(message);
  }
}

export class ListenSTT extends stt.STT {
  label = "stt-b.ListenSTT";
  readonly opts: ListenSttOptions;
  readonly waker: Waker;
  /** Set by the worker: decides about each final before the framework sees it. */
  guard?: TurnGuard;

  constructor(opts: ListenSttOptions) {
    super({ streaming: true, interimResults: true });
    this.opts = { ...opts, baseUrl: opts.baseUrl.replace(/\/+$/, "") };
    this.waker = new Waker({ url: `${this.opts.baseUrl}/health`, headers: { "x-api-key": opts.apiKey }, limitMs: opts.limitMs, name: `stt-b ${opts.model}` });
  }

  override get model(): string {
    return this.opts.model;
  }

  override get provider(): string {
    return "custom-models-inference";
  }

  override prewarm(): void {
    void this.waker.wake();
  }

  get listenUrl(): string {
    const url = new URL(`${this.opts.baseUrl.replace(/^http/, "ws")}/v1/listen`);
    url.searchParams.set("language", this.opts.language ?? "multi");
    url.searchParams.set("interim_results", "true");
    url.searchParams.set("encoding", "linear16");
    url.searchParams.set("sample_rate", String(SAMPLE_RATE));
    url.searchParams.set("channels", "1");
    return url.toString();
  }

  /** One attempt: a socket that has said `Status ready`. Throws `Retry` for what a new attempt can fix. */
  #connectOnce(signal: AbortSignal): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.listenUrl, { headers: { "x-api-key": this.opts.apiKey } });
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        ws.removeAllListeners();
        ws.on("error", () => undefined);
        ws.close();
        reject(error);
      };
      const timer = setTimeout(() => fail(new Retry(`no Status ready in ${READY_TIMEOUT_MS}ms`, 0)), READY_TIMEOUT_MS);
      const onAbort = () => fail(new APIConnectionError({ message: "STT-B: aborted while connecting", options: { retryable: false } }));
      signal.addEventListener("abort", onAbort, { once: true });
      ws.on("error", (error) => fail(new Retry(`cannot reach the gateway (${error.message})`, 2)));
      ws.once("unexpected-response", (_req, res) => {
        const status = res.statusCode ?? 0;
        if (status === 429 || status === 503) {
          const header = Number(res.headers["retry-after"]);
          fail(new Retry(`upgrade HTTP ${status}`, Number.isFinite(header) ? header : 30));
        } else {
          fail(new APIStatusError({ message: `STT-B: WebSocket upgrade refused: HTTP ${status}`, options: { statusCode: status, retryable: false } }));
        }
      });
      // 1013: the models still load. 4400: a bad query parameter, which a retry cannot fix.
      ws.once("close", (code, reason) => {
        const why = `closed before ready (${code}) ${reason.toString()}`.trim();
        if (code === 4400) fail(new APIStatusError({ message: `STT-B: ${why}`, options: { statusCode: 400, retryable: false } }));
        else fail(new Retry(why, code === 1013 ? 5 : 2));
      });
      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        const message = parse(data);
        if (message.type === "Status" && message.state === "ready") {
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          ws.removeAllListeners();
          // A socket error with nobody listening must not crash the worker.
          ws.on("error", () => undefined);
          resolve(ws);
        }
      });
    });
  }

  /** A ready socket; a starting container or a drop connects again until the limit. */
  async connect(signal: AbortSignal, log: (message: string) => void): Promise<WebSocket> {
    const t0 = Date.now();
    const limitMs = this.opts.limitMs ?? WAKE_LIMIT_MS;
    for (let attempt = 1; ; attempt += 1) {
      try {
        const ws = await this.#connectOnce(signal);
        log(`ready in ${Date.now() - t0}ms (attempt ${attempt})`);
        return ws;
      } catch (e) {
        if (!(e instanceof Retry)) throw e;
        const leftMs = limitMs - (Date.now() - t0);
        if (leftMs <= 0) throw new APIConnectionError({ message: `STT-B: not ready after ${Date.now() - t0}ms (${e.message})`, options: { retryable: false } });
        log(`attempt ${attempt}: ${e.message}, again in ${e.waitS}s`);
        await sleep(Math.min(e.waitS * 1000, leftMs), signal);
        if (signal.aborted) throw new APIConnectionError({ message: "STT-B: aborted", options: { retryable: false } });
      }
    }
  }

  protected async _recognize(_buffer: AudioBuffer): Promise<stt.SpeechEvent> {
    throw new Error("STT-B: use stream(); batch goes through /v1beta/interactions, which this plugin does not call");
  }

  stream(options?: { connOptions?: APIConnectOptions }): ListenSpeechStream {
    const stream = new ListenSpeechStream(this, options?.connOptions);
    this.streams.add(stream);
    return stream;
  }

  /** Streams whose `run` has not ended: `finalize` reaches them. */
  readonly streams = new Set<ListenSpeechStream>();
  #finalizeTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * The session VAD: the learner started (true) or stopped (false) speaking. A stop asks the server to
   * close its open segment soon, so the final comes one decode after the speech instead of whenever
   * the server's own VAD ends the segment (seconds later, docs/2026-12-26-one-question-three-turns.md).
   * The Node SDK never flushes an STT stream itself (project memory 63896764).
   */
  userSpeech(speaking: boolean, delayMs = FINALIZE_AFTER_SILENCE_MS): void {
    clearTimeout(this.#finalizeTimer);
    this.#finalizeTimer = undefined;
    if (speaking) return;
    this.#finalizeTimer = setTimeout(() => this.finalize(), delayMs);
    this.#finalizeTimer.unref?.();
  }

  /** `Finalize` on every open stream (a framework flush is `Finalize`). A stream already ending is skipped. */
  finalize(): void {
    for (const stream of this.streams) {
      try {
        stream.flush();
      } catch {
        // Its input is closed: the stream is ending and has nothing left to finalize.
      }
    }
  }
}

/** Turns `Results` into speech events; `offset` is where this socket starts in the framework's audio clock. */
export function resultEvents(message: ListenResults, offset: number, fallbackLanguage: string, speaking: boolean): { events: stt.SpeechEvent[]; speaking: boolean } {
  const alt = message.channel?.alternatives?.[0];
  const text = alt?.transcript?.trim() ?? "";
  if (!text) return { events: [], speaking };
  const start = (message.start ?? 0) + offset;
  const data: stt.SpeechData = {
    language: (alt?.language || fallbackLanguage) as stt.SpeechData["language"],
    text,
    startTime: start,
    endTime: start + (message.duration ?? 0),
    confidence: alt?.confidence ?? 1,
  };
  const events: stt.SpeechEvent[] = speaking ? [] : [{ type: stt.SpeechEventType.START_OF_SPEECH }];
  if (!message.is_final) return { events: [...events, { type: stt.SpeechEventType.INTERIM_TRANSCRIPT, alternatives: [data] }], speaking: true };
  return { events: [...events, { type: stt.SpeechEventType.FINAL_TRANSCRIPT, alternatives: [data] }, { type: stt.SpeechEventType.END_OF_SPEECH }], speaking: false };
}

/** Where a sample of the stream sits on the wall clock. Frames arrive live, so one point per gap is enough. */
export interface ClockPoint {
  sample: number;
  wallMs: number;
}

/** A frame this much later than its sample count predicts starts a new clock point: a muted mic sends no frames. */
export const CLOCK_GAP_MS = 250;

/** The wall time of stream second `sec`, from the last clock point at or before it. */
export function wallAt(clock: readonly ClockPoint[], sec: number): number {
  const sample = sec * SAMPLE_RATE;
  let point = clock[0]!;
  for (const p of clock) if (p.sample <= sample) point = p;
  return point.wallMs + ((sample - point.sample) / SAMPLE_RATE) * 1000;
}

/** The wall-clock audio a Results message covers. `socketStartSec`: where the socket's first sample sits on the stream's clock. */
export function audioWindow(message: ListenResults, socketStartSec: number, clock: readonly ClockPoint[]): AudioWindow {
  const start = socketStartSec + (message.start ?? 0);
  return { startMs: wallAt(clock, start), endMs: wallAt(clock, start + (message.duration ?? 0)) };
}

export class ListenSpeechStream extends stt.SpeechStream {
  label = "stt-b.ListenSpeechStream";
  readonly #owner: ListenSTT;

  // No parameter properties: `node` strips types natively (`lk agent console`) and rejects them.
  constructor(owner: ListenSTT, connOptions?: APIConnectOptions) {
    // The sample rate makes the base class resample every pushed frame to 16 kHz.
    super(owner, SAMPLE_RATE, connOptions);
    this.#owner = owner;
  }

  protected async run(): Promise<void> {
    const streamId = randomUUID().slice(0, 8);
    const log = (message: string) => console.log(`[stt-b ${streamId}] ${message}`);
    const t0 = Date.now();
    const fallbackLanguage = this.#owner.opts.language ?? "";
    let ws: WebSocket | undefined;
    let inputEnded = false;
    let finals = 0;
    let speaking = false;
    // Stream samples → wall clock (see wallAt); a point at the first frame and after each gap.
    const clock: ClockPoint[] = [];
    let receivedSamples = 0;
    const put = (event: stt.SpeechEvent) => {
      if (!this.queue.closed) this.queue.put(event);
    };

    // Audio that arrives while no socket is ready (the first connect, a reconnect) waits here and goes
    // out first on the next socket; without it the learner's first words are lost.
    const pending: Buffer[] = [];
    let pendingBytes = 0;
    // Samples counted on the audio clock, sent or dropped: where the next socket's first sample sits.
    let clockSamples = 0;
    const isOpen = () => ws?.readyState === WebSocket.OPEN;
    const sendAudio = (pcm: Buffer) => {
      if (isOpen()) {
        ws!.send(pcm);
        clockSamples += pcm.length / 2;
        return;
      }
      pending.push(pcm);
      pendingBytes += pcm.length;
      while (pendingBytes > MAX_PENDING_BYTES) {
        const dropped = pending.shift()!;
        pendingBytes -= dropped.length;
        clockSamples += dropped.length / 2;
      }
    };

    // One sender for the whole stream: it writes to whichever socket is open now.
    const sender = (async () => {
      for await (const input of this.input) {
        if (input !== ListenSpeechStream.FLUSH_SENTINEL) {
          const now = Date.now();
          const last = clock.at(-1);
          if (!last || now - wallAt([last], receivedSamples / SAMPLE_RATE) > CLOCK_GAP_MS) clock.push({ sample: receivedSamples, wallMs: now });
          if (clock.length > 200) clock.splice(1, 1);
          const pcm = pcmBytes(input);
          receivedSamples += pcm.length / 2;
          sendAudio(pcm);
        }
        else if (isOpen()) {
          ws!.send(JSON.stringify({ type: "Finalize" }));
          log(`Finalize at ${(receivedSamples / SAMPLE_RATE).toFixed(2)}s`);
        }
      }
      inputEnded = true;
      if (isOpen()) ws!.send(JSON.stringify({ type: "CloseStream" }));
    })();
    // It ends when the input closes, which can be after `run` returns.
    sender.catch((e: unknown) => log(`sender failed: ${e instanceof Error ? e.message : String(e)}`));

    try {
      while ((!inputEnded || pending.length > 0) && !this.abortSignal.aborted) {
        ws = await this.#owner.connect(this.abortSignal, log);
        // `start` in Results counts from this socket's first sample.
        const socketStartSec = clockSamples / SAMPLE_RATE;
        const offset = this.startTimeOffset + socketStartSec;
        if (pending.length > 0) log(`sending ${(pendingBytes / 2 / SAMPLE_RATE).toFixed(1)}s of audio held while connecting`);
        for (const pcm of pending.splice(0)) sendAudio(pcm);
        pendingBytes = 0;
        if (inputEnded) ws.send(JSON.stringify({ type: "CloseStream" }));
        const socket = ws;
        const closed = await new Promise<number>((resolve) => {
          const onAbort = () => resolve(-1);
          this.abortSignal.addEventListener("abort", onAbort, { once: true });
          socket.on("message", (data, isBinary) => {
            if (isBinary) return;
            const message = parse(data);
            if (message.type === "Results") {
              const text = message.channel?.alternatives?.[0]?.transcript?.trim() ?? "";
              if (text && clock.length > 0 && (message.is_final || !speaking)) {
                const now = Date.now();
                const w = audioWindow(message, socketStartSec, clock);
                const at = (ms: number) => ((ms - clock[0]!.wallMs) / 1000).toFixed(2);
                log(`${message.is_final ? (message.from_finalize ? "final (Finalize)" : "final") : "first partial"} ${text.length}ch audio ${at(w.startMs)}–${at(w.endMs)}s lag ${((now - w.endMs) / 1000).toFixed(2)}s`);
                const verdict = message.is_final ? (this.#owner.guard?.onFinal(text, w, now) ?? "forward") : "forward";
                if (verdict !== "forward") {
                  if (verdict === "drop") log(`dropped final (${text.length}ch): no learner speech in ${at(w.startMs)}–${at(w.endMs)}s`);
                  else log(`final (${text.length}ch) absorbed into the waiting turn`);
                  if (speaking) put({ type: stt.SpeechEventType.END_OF_SPEECH });
                  speaking = false;
                  return;
                }
              }
              const out = resultEvents(message, offset, fallbackLanguage, speaking);
              speaking = out.speaking;
              if (message.is_final && out.events.length > 0) finals += 1;
              out.events.forEach(put);
            } else if (message.type === "Reconnect") {
              log("the gateway asks for a new connection");
              socket.close();
            }
          });
          socket.on("close", (code) => {
            this.abortSignal.removeEventListener("abort", onAbort);
            resolve(code);
          });
        });
        if (closed !== 1000 && !inputEnded && !this.abortSignal.aborted) log(`socket closed (${closed}), connecting again`);
        if (speaking) {
          speaking = false;
          put({ type: stt.SpeechEventType.END_OF_SPEECH });
        }
      }
      log(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s, ${finals} finals`);
    } finally {
      this.#owner.streams.delete(this);
      ws?.close();
    }
  }
}

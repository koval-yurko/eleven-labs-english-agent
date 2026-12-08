/**
 * TTS-B (Qwen3-TTS 1.7B Base, a voice clone on vLLM-Omni) behind our gateway, as a LiveKit `tts.TTS`.
 * `{ streaming: false }`: the session wraps it in `tts.StreamAdapter`, which cuts a reply into
 * sentences and calls `synthesize()` once per sentence: one `POST /v1/audio/speech` that streams raw
 * PCM16 LE, 24 kHz mono, as the model makes it. Every request clones the voice of `refAudio` again
 * (the endpoint has no voice ids). Research: docs/2026-12-02-livekit-own-llm-stt-tts-endpoints.md §9.
 *
 * The StreamAdapter starts every sentence of a reply at once, and TTS-B runs slower than real time
 * with more than 2 requests at once (RTF ~1.04 with 2). So at most `MAX_IN_FLIGHT` requests are open:
 * the sentence playing and the next one. The rest wait here, and an aborted one never leaves.
 *
 * The endpoint scales to 0. `wake()` calls `GET /health` until the container runs, then makes one
 * short synthesis, because the first one after `/health` 200 took 28.7 s (custom-models-inference
 * issue #2). The worker holds `tutor.ready` until `wake()` resolves (`agent.ts`).
 *
 * Every sentence logs a `[tts-b …]` line to the worker's stdout.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { type APIConnectOptions, APIConnectionError, APIStatusError, AudioByteStream, tts } from "@livekit/agents";
import type { AudioFrame } from "@livekit/rtc-node";
import { WAKE_LIMIT_MS, wakeUp } from "@tutor/llm/wake";
import { Gate } from "./gate.ts";

const SAMPLE_RATE = 24000;
const NUM_CHANNELS = 1;
/** The sentence playing plus the next one, so the next one's ~1.2 s start is hidden. */
const MAX_IN_FLIGHT = 2;
/** How long a request may wait for its first audio (warm: 1.0–1.4 s). */
const FIRST_AUDIO_TIMEOUT_MS = 30_000;
/** The warm-up synthesis: short, so it costs little GPU time. */
const WARMUP_TEXT = "Hello.";

export const TTS_B_MODEL = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";

export interface TtsBOptions {
  /** The gateway root with its platform, e.g. `https://…gateway.dev/modal`. */
  baseUrl: string;
  /** Sent as `x-api-key`. */
  apiKey: string;
  /** The voice to clone: a data URL of a 5–10 s WAV clip (`wavDataUrl`). */
  refAudio: string;
  /** The exact words of `refAudio`. */
  refText: string;
  /** The language of the text, by name (`English`). */
  language: string;
  /** How long `wake()` may take in all. Default 10 min. */
  wakeLimitMs?: number;
}

const clips = new Map<string, string>();
/** A WAV file as a data URL, read once per process. */
export function wavDataUrl(path: string): string {
  let url = clips.get(path);
  if (url === undefined) {
    url = `data:audio/wav;base64,${readFileSync(path).toString("base64")}`;
    clips.set(path, url);
  }
  return url;
}

export class TtsBTTS extends tts.TTS {
  label = "tts-b.TTS";
  readonly opts: TtsBOptions;
  readonly gate = new Gate(MAX_IN_FLIGHT);
  readonly #closed = new AbortController();
  #wakeup: Promise<boolean> | undefined;

  constructor(opts: TtsBOptions) {
    super(SAMPLE_RATE, NUM_CHANNELS, { streaming: false });
    this.opts = { ...opts, baseUrl: opts.baseUrl.replace(/\/+$/, "") };
  }

  override get model(): string {
    return TTS_B_MODEL;
  }

  override get provider(): string {
    return "tts-b";
  }

  get wakeLimitMs(): number {
    return this.opts.wakeLimitMs ?? WAKE_LIMIT_MS;
  }

  headers(): Record<string, string> {
    return { "content-type": "application/json", "x-api-key": this.opts.apiKey };
  }

  request(text: string, signal: AbortSignal): Promise<Response> {
    const { baseUrl, language, refAudio, refText } = this.opts;
    return fetch(`${baseUrl}/v1/audio/speech`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        model: TTS_B_MODEL,
        input: text,
        language,
        ref_audio: refAudio,
        ref_text: refText,
        response_format: "pcm",
        stream: true,
        stream_format: "audio",
      }),
      signal,
    });
  }

  /**
   * Resolves `true` once the endpoint runs and has made one synthesis, `false` if it gives up (the
   * limit, another status, a failed warm-up, `close()`). One wake-up per TTS, however often called.
   */
  wake(): Promise<boolean> {
    this.#wakeup ??= this.#wake();
    return this.#wakeup;
  }

  async #wake(): Promise<boolean> {
    const t0 = Date.now();
    const log = (message: string) => console.log(`[tts-b] ${message}`);
    const signal = this.#closed.signal;
    const headers = { "x-api-key": this.opts.apiKey };
    const awake = await wakeUp({ url: `${this.opts.baseUrl}/health`, headers, limitMs: this.wakeLimitMs, signal, log });
    const leftMs = this.wakeLimitMs - (Date.now() - t0);
    if (!awake || leftMs <= 0) return false;
    try {
      const res = await this.request(WARMUP_TEXT, AbortSignal.any([signal, AbortSignal.timeout(leftMs)]));
      const bytes = (await res.arrayBuffer()).byteLength;
      log(`warm-up synthesis HTTP ${res.status} in ${Date.now() - t0}ms, ${bytes} bytes`);
      return res.ok && bytes > 0;
    } catch (e) {
      log(`warm-up synthesis failed after ${Date.now() - t0}ms: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  synthesize(text: string, connOptions?: APIConnectOptions, abortSignal?: AbortSignal): tts.ChunkedStream {
    return new TtsBChunkedStream(this, text, connOptions, abortSignal);
  }

  stream(): tts.SynthesizeStream {
    throw new Error("TTS-B does not stream text in; the session wraps it in tts.StreamAdapter");
  }

  override async close(): Promise<void> {
    this.#closed.abort();
    await super.close();
  }
}

class TtsBChunkedStream extends tts.ChunkedStream {
  label = "tts-b.ChunkedStream";
  readonly #owner: TtsBTTS;

  // No parameter properties: `node` strips types natively (`lk agent console`) and rejects them.
  constructor(owner: TtsBTTS, text: string, connOptions?: APIConnectOptions, abortSignal?: AbortSignal) {
    super(text, owner, connOptions, abortSignal);
    this.#owner = owner;
  }

  protected async run(): Promise<void> {
    const { gate } = this.#owner;
    const signal = this.abortSignal;
    const requestId = randomUUID().slice(0, 8);
    const text = this.inputText;
    const log = (message: string) => console.log(`[tts-b ${requestId}] ${message}`);
    const t0 = Date.now();

    if (!(await gate.acquire(signal))) return; // talked over while still in line: never sent
    const waitedMs = Date.now() - t0;
    const sent = Date.now();
    let bytes = 0;
    let firstAudioMs: number | null = null;
    // Times out the wait for the first audio only; once audio flows, the sentence may take as long as it lasts.
    const firstAudio = new AbortController();
    const timer = setTimeout(() => firstAudio.abort(), FIRST_AUDIO_TIMEOUT_MS);
    try {
      const res = await this.#owner.request(text, AbortSignal.any([signal, firstAudio.signal]));
      if (!res.ok) {
        const body = (await res.text()).slice(0, 300);
        throw new APIStatusError({
          message: `TTS-B /v1/audio/speech HTTP ${res.status}: ${body}`,
          // 429: the container is starting again; 5xx may pass. Another 4xx fails the same way again.
          options: { statusCode: res.status, retryable: res.status === 429 || res.status >= 500 },
        });
      }
      if (!res.body) throw new APIConnectionError({ message: "TTS-B /v1/audio/speech returned no body" });

      const bstream = new AudioByteStream(SAMPLE_RATE, NUM_CHANNELS);
      // One frame is held back so the last one can be marked `final`.
      let held: AudioFrame | undefined;
      const emit = (frame: AudioFrame) => {
        if (held) this.queue.put({ requestId, segmentId: requestId, frame: held, final: false });
        held = frame;
      };
      for await (const chunk of res.body) {
        if (firstAudioMs === null) {
          firstAudioMs = Date.now() - sent;
          clearTimeout(timer);
        }
        bytes += chunk.byteLength;
        for (const frame of bstream.write(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength))) emit(frame);
      }
      for (const frame of bstream.flush()) emit(frame);
      if (held) this.queue.put({ requestId, segmentId: requestId, frame: held, final: true });
      log(
        `done in ${Date.now() - t0}ms firstAudio=${firstAudioMs ?? "-"}ms waited=${waitedMs}ms ` +
          `audio=${(bytes / (SAMPLE_RATE * 2)).toFixed(1)}s chars=${text.length}` +
          (bytes === 0 ? " — FINISHED WITH NO AUDIO" : ""),
      );
    } catch (error) {
      if (signal.aborted) {
        log(`cancelled after ${Date.now() - t0}ms (barge-in or teardown): ${(bytes / (SAMPLE_RATE * 2)).toFixed(1)}s audio`);
        return;
      }
      const message = firstAudio.signal.aborted && firstAudioMs === null
        ? `no audio within ${FIRST_AUDIO_TIMEOUT_MS}ms`
        : error instanceof Error ? error.message : String(error);
      log(`FAILED after ${Date.now() - t0}ms firstAudio=${firstAudioMs ?? "-"}ms bytes=${bytes} chars=${text.length}: ${message}`);
      if (error instanceof APIStatusError || (error instanceof APIConnectionError && !error.retryable)) throw error;
      // A retry replays the whole sentence, so only one that has played nothing may retry.
      throw new APIConnectionError({ message: `TTS-B: ${message}`, options: { retryable: bytes === 0 } });
    } finally {
      clearTimeout(timer);
      gate.release();
    }
  }
}

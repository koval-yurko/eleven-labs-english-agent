/**
 * STT-A (Qwen3-ASR 1.7B behind our gateway) as a LiveKit `stt.STT`: batch only. One utterance in,
 * `POST /v1beta/interactions` with the audio as a base64 16 kHz mono WAV, one `FINAL_TRANSCRIPT` out.
 * Research and live numbers: docs/2026-12-02-livekit-own-llm-stt-tts-endpoints.md §10; the API:
 * https://storage.googleapis.com/custom-models-inference-ui/api/stt-a-qwen3-asr-diar.json.
 *
 * `streaming: false`, so `voice.Agent` wraps it in `stt.StreamAdapter` with the session's VAD (its
 * default Silero): the VAD cuts each utterance, and the Node "no flush at end of speech" problem does
 * not apply. No interim text: the phone shows the learner's line at the end of the turn.
 *
 * The adapter's own retry, because `StreamAdapter` drops the learner's turn when `recognize` throws:
 * a container that scaled to 0 mid-lesson (idle ~5 min) answers 429/503 for 1–5 min, and the call
 * repeats after `Retry-After` until the wake-up limit. The `waker` holds the session start until the
 * container is up and has done one transcription (the first after `/health` took 8.3 s), and keeps it
 * up during the lesson.
 *
 * Logs `[stt-a …]` lines: timing and sizes, never the learner's words.
 */
import { APIConnectionError, APIStatusError, type AudioBuffer, mergeFrames, stt } from "@livekit/agents";
import { AudioFrame, AudioResampler } from "@livekit/rtc-node";
import { isStarting, retryAfterS, sleep, Waker, WAKE_LIMIT_MS, WAKE_REQUEST_TIMEOUT_MS } from "@tutor/llm/wake";

const SAMPLE_RATE = 16000;
/** While a lesson is open, `/health` this often: the container scales to 0 after ~5 min idle. */
export const STT_A_KEEP_ALIVE_MS = 4 * 60_000;

export interface InteractionsSttOptions {
  /** The gateway root with the platform, e.g. `https://…gateway.dev/modal`. */
  baseUrl: string;
  /** Sent as `x-api-key`. */
  apiKey: string;
  /** The model name for logs and metrics; the gateway serves one model. */
  model: string;
  /** One ISO code, or absent for auto-detect (learners answer in English and Russian). */
  language?: string;
  /** How long a call may wait for a starting container, and the wake-up limit. Default 10 min. */
  limitMs?: number;
}

interface InteractionResponse {
  id?: string;
  output_text?: string;
  language?: string;
}

/** Mono 16 kHz 16-bit PCM in a WAV container. */
export function wavBytes(frame: AudioFrame): Buffer {
  const mono = to16kMono(frame);
  const pcm = Buffer.from(mono.data.buffer, mono.data.byteOffset, mono.data.byteLength);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function to16kMono(frame: AudioFrame): AudioFrame {
  let mono = frame;
  if (frame.channels > 1) {
    const data = new Int16Array(frame.samplesPerChannel);
    for (let i = 0; i < frame.samplesPerChannel; i += 1) {
      let sum = 0;
      for (let c = 0; c < frame.channels; c += 1) sum += frame.data[i * frame.channels + c]!;
      data[i] = Math.round(sum / frame.channels);
    }
    mono = new AudioFrame(data, frame.sampleRate, 1, frame.samplesPerChannel);
  }
  if (mono.sampleRate === SAMPLE_RATE) return mono;
  const resampler = new AudioResampler(mono.sampleRate, SAMPLE_RATE, 1);
  try {
    return mergeFrames([...resampler.push(mono), ...resampler.flush()]);
  } finally {
    resampler.close();
  }
}

export class InteractionsSTT extends stt.STT {
  label = "stt-a.InteractionsSTT";
  readonly opts: InteractionsSttOptions;
  readonly waker: Waker;

  constructor(opts: InteractionsSttOptions) {
    super({ streaming: false, interimResults: false });
    this.opts = { ...opts, baseUrl: opts.baseUrl.replace(/\/+$/, "") };
    this.waker = new Waker({
      url: `${this.opts.baseUrl}/health`,
      headers: { "x-api-key": opts.apiKey },
      limitMs: opts.limitMs,
      name: `stt-a ${opts.model}`,
      // 0.5 s of silence: it loads the models like a real turn, and its text is thrown away.
      afterUp: (signal) => this.#transcribe(wavBytes(new AudioFrame(new Int16Array(SAMPLE_RATE / 2), SAMPLE_RATE, 1, SAMPLE_RATE / 2)), signal).then(() => undefined),
      keepAliveMs: STT_A_KEEP_ALIVE_MS,
    });
  }

  override get model(): string {
    return this.opts.model;
  }

  override get provider(): string {
    return "custom-models-inference";
  }

  /** The session calls it when the agent starts; the worker awaits the same wake-up before `tutor.ready`. */
  override prewarm(): void {
    void this.waker.wake();
  }

  /** The request body: one inline WAV, verbatim, no diarization and no timestamps. */
  requestBody(wav: Buffer): Record<string, unknown> {
    return {
      input: [{ type: "file", data: wav.toString("base64") }],
      generation_config: {
        transcription_config: {
          mode: "verbatim",
          ...(this.opts.language ? { language_codes: [this.opts.language] } : {}),
        },
      },
    };
  }

  /**
   * One transcription. 429/503 (a starting container) and a network error repeat after
   * `Retry-After` until the limit; any other status fails at once.
   */
  async #transcribe(wav: Buffer, signal?: AbortSignal): Promise<InteractionResponse> {
    const t0 = Date.now();
    const limitMs = this.opts.limitMs ?? WAKE_LIMIT_MS;
    const leftMs = () => limitMs - (Date.now() - t0);
    const abort = signal ?? new AbortController().signal;
    const body = JSON.stringify(this.requestBody(wav));
    for (let attempt = 1; ; attempt += 1) {
      let waitS: number;
      let reason: string;
      try {
        const res = await fetch(`${this.opts.baseUrl}/v1beta/interactions`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": this.opts.apiKey },
          body,
          signal: AbortSignal.any([abort, AbortSignal.timeout(Math.max(1, Math.min(WAKE_REQUEST_TIMEOUT_MS, leftMs())))]),
        });
        if (res.ok) return (await res.json()) as InteractionResponse;
        const detail = await res.text().catch(() => "");
        if (!isStarting(res.status)) {
          throw new APIStatusError({
            message: `STT-A: HTTP ${res.status} ${detail.slice(0, 300)}`,
            options: { statusCode: res.status, body: { detail }, retryable: false },
          });
        }
        waitS = retryAfterS(res);
        reason = `HTTP ${res.status}`;
      } catch (e) {
        if (e instanceof APIStatusError || abort.aborted) throw e;
        waitS = e instanceof Error && e.name === "TimeoutError" ? 0 : 2;
        reason = e instanceof Error ? e.message : String(e);
      }
      if (leftMs() <= 0) {
        throw new APIConnectionError({ message: `STT-A: still not answering after ${Date.now() - t0}ms (${reason})`, options: { retryable: false } });
      }
      console.log(`[stt-a ${this.opts.model}] attempt ${attempt}: ${reason}, again in ${waitS}s`);
      await sleep(Math.min(waitS * 1000, Math.max(0, leftMs())), abort);
      if (abort.aborted) throw new APIConnectionError({ message: "STT-A: aborted", options: { retryable: false } });
    }
  }

  protected async _recognize(buffer: AudioBuffer, abortSignal?: AbortSignal): Promise<stt.SpeechEvent> {
    const frame = mergeFrames(buffer);
    const seconds = frame.samplesPerChannel / frame.sampleRate;
    const t0 = Date.now();
    const answer = await this.#transcribe(wavBytes(frame), abortSignal);
    const text = (answer.output_text ?? "").trim();
    console.log(`[stt-a ${this.opts.model}] ${seconds.toFixed(1)}s of audio → ${text.length} chars, lang=${answer.language || "-"} in ${Date.now() - t0}ms`);
    return {
      type: stt.SpeechEventType.FINAL_TRANSCRIPT,
      requestId: answer.id,
      alternatives: [
        {
          language: (answer.language || this.opts.language || "") as stt.SpeechData["language"],
          text,
          startTime: 0,
          endTime: seconds,
          confidence: 1,
        },
      ],
    };
  }

  stream(): stt.SpeechStream {
    throw new Error("STT-A has no streaming route; the agent wraps it in stt.StreamAdapter with the session's VAD");
  }
}

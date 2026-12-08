/**
 * The wake-up of an endpoint that scales to 0 (our custom-models-inference gateways: LLM-A, STT-A,
 * STT-B, TTS-B). Every one has `GET /health`: it answers 429 (`Retry-After: 30`) while the container
 * starts (1–5 min), 503 while the model loads, 200 once it serves. Shared by `OpenAiCompatLLM` and the
 * voice worker's TTS-B and STT plugins. docs/2026-12-02-livekit-own-llm-stt-tts-endpoints.md §7.5, §10, §11.
 */

/** How long the wake-up keeps asking a starting endpoint before it gives up. */
export const WAKE_LIMIT_MS = 10 * 60_000;
/**
 * The longest one wake-up `GET` may stay open. A starting gateway can hold the request open for
 * minutes instead of answering 429, so without this the limit above would not stop the wait.
 */
export const WAKE_REQUEST_TIMEOUT_MS = 60_000;

/** Resolves after `ms`, or at once when `signal` aborts. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** A starting endpoint: retry the same call later. */
export const isStarting = (status: number) => status === 429 || status === 503;

/** `Retry-After` in seconds; 30 (the gateway's own value) when it is missing or not a number. */
export function retryAfterS(res: Response): number {
  const header = res.headers.get("retry-after");
  return header !== null && header.trim() !== "" && Number.isFinite(Number(header)) ? Number(header) : 30;
}

export interface WakeOptions {
  url: string;
  headers: Record<string, string>;
  limitMs: number;
  signal: AbortSignal;
  log: (message: string) => void;
}

/**
 * `GET url` until it stops answering 429/503 (or a network error or a request with no answer).
 * Resolves `true` on 2xx, `false` on another status, the limit or an abort. Each request and each
 * wait stops at the limit, so the limit is a hard cap.
 */
export async function wakeUp({ url, headers, limitMs, signal, log }: WakeOptions): Promise<boolean> {
  const t0 = Date.now();
  const leftMs = () => limitMs - (Date.now() - t0);
  while (!signal.aborted) {
    if (leftMs() <= 0) {
      log(`still starting after ${Date.now() - t0}ms, wake-up gives up`);
      return false;
    }
    const timeoutMs = Math.min(WAKE_REQUEST_TIMEOUT_MS, leftMs());
    let waitS: number;
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
      await res.body?.cancel();
      if (!isStarting(res.status)) {
        log(`wake-up HTTP ${res.status} after ${Date.now() - t0}ms`);
        return res.ok;
      }
      waitS = retryAfterS(res);
      log(`starting (${res.status}), asking again in ${waitS}s`);
    } catch (e) {
      if (signal.aborted) break;
      if (e instanceof Error && e.name === "TimeoutError") {
        waitS = 0;
        log(`wake-up request had no answer in ${timeoutMs}ms, asking again`);
      } else {
        waitS = 5;
        log(`wake-up request failed (${e instanceof Error ? e.message : String(e)}), asking again in ${waitS}s`);
      }
    }
    await sleep(Math.min(waitS * 1000, Math.max(0, leftMs())), signal);
  }
  return false;
}

export interface WakerOptions {
  /** The `GET` that starts the container, e.g. `<gateway>/modal/health`. */
  url: string;
  headers: Record<string, string>;
  /** How long the wake-up may take in all. Default 10 min (a cold start took 329 s on 2026-12-05). */
  limitMs?: number;
  /** Prefix of the log lines, e.g. `openai-compat gemma-4-12b`. */
  name: string;
  /**
   * Runs once `/health` answers 200, inside the same limit: a first real call, for an endpoint whose
   * `/health` does not load the model (STT-A: the first transcription after it took 8.3 s). A failure
   * only logs; the endpoint is up.
   */
  afterUp?: (signal: AbortSignal) => Promise<void>;
  /** While a lesson is open, `GET url` this often so the container does not scale to 0 (idle ~5 min). */
  keepAliveMs?: number;
}

/** One endpoint's wake-up: shared by the session's `prewarm` and the worker's wait for `tutor.ready`. */
export class Waker {
  readonly opts: WakerOptions;
  #wakeup: Promise<boolean> | undefined;

  constructor(opts: WakerOptions) {
    this.opts = opts;
  }

  get limitMs(): number {
    return this.opts.limitMs ?? WAKE_LIMIT_MS;
  }

  #log(message: string): void {
    console.log(`[${this.opts.name}] ${message}`);
  }

  /** Resolves `true` once the endpoint is up, `false` if it gives up (time limit, another status, abort). */
  wake(signal?: AbortSignal): Promise<boolean> {
    this.#wakeup ??= this.#wakeLoop(signal ?? new AbortController().signal);
    return this.#wakeup;
  }

  async #wakeLoop(signal: AbortSignal): Promise<boolean> {
    const t0 = Date.now();
    const log = (message: string) => this.#log(message);
    if (!(await wakeUp({ url: this.opts.url, headers: this.opts.headers, limitMs: this.limitMs, signal, log }))) return false;
    if (this.opts.afterUp) await this.#afterUp(signal, this.limitMs - (Date.now() - t0));
    return true;
  }

  async #afterUp(signal: AbortSignal, leftMs: number): Promise<void> {
    const t0 = Date.now();
    try {
      await this.opts.afterUp!(AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, leftMs))]));
      this.#log(`warm-up call done in ${Date.now() - t0}ms`);
    } catch (e) {
      this.#log(`warm-up call failed after ${Date.now() - t0}ms: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** `GET url` every `keepAliveMs` until `signal` aborts; nothing when the option is unset. Failures only log. */
  keepAlive(signal: AbortSignal): void {
    const everyMs = this.opts.keepAliveMs;
    if (!everyMs || signal.aborted) return;
    const timer = setInterval(() => {
      fetch(this.opts.url, { headers: this.opts.headers, signal: AbortSignal.any([signal, AbortSignal.timeout(WAKE_REQUEST_TIMEOUT_MS)]) })
        .then(async (res) => {
          await res.body?.cancel();
          if (!res.ok) this.#log(`keep-alive HTTP ${res.status}`);
        })
        .catch((e: unknown) => {
          if (!signal.aborted) this.#log(`keep-alive failed: ${e instanceof Error ? e.message : String(e)}`);
        });
    }, everyMs);
    signal.addEventListener("abort", () => clearInterval(timer), { once: true });
  }
}

/** The waker of a model object (LLM, STT) that has one; `undefined` for a model with nothing to wake. */
export function wakerOf(model: unknown): Waker | undefined {
  const waker = (model as { waker?: unknown } | null)?.waker;
  return waker instanceof Waker ? waker : undefined;
}

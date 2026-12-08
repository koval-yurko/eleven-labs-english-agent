/**
 * The wake-up of an endpoint that scales to 0 (our own LLM, TTS and STT behind the gateway): `GET`
 * its wake URL until it stops answering 429/503. Shared by `OpenAiCompatLLM` and the voice worker's
 * TTS-B adapter. docs/2026-12-02-livekit-own-llm-stt-tts-endpoints.md §7.5.
 */

/** How long the wake-up keeps asking a starting endpoint before it gives up (a cold start took 329 s on 2026-12-05). */
export const WAKE_LIMIT_MS = 10 * 60_000;
/**
 * The longest one wake-up `GET` may stay open. A starting gateway can hold the request open for
 * minutes instead of answering 429, so without this the limit would not stop the wait.
 */
const WAKE_REQUEST_TIMEOUT_MS = 60_000;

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
      if (res.status !== 429 && res.status !== 503) {
        log(`wake-up HTTP ${res.status} after ${Date.now() - t0}ms`);
        return res.ok;
      }
      const header = res.headers.get("retry-after");
      waitS = header !== null && Number.isFinite(Number(header)) ? Number(header) : 30;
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

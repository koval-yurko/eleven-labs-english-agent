/**
 * One learner utterance, one turn — for an STT whose finals come late (STT-B Whisper).
 *
 * `@livekit/agents` 1.9.1 joins finals into one turn only until it commits, about `minDelay` after
 * the speech ends. A final that comes later is committed alone, and every final that reaches the
 * SDK interrupts the reply that is playing (`interruptByAudioActivity`). So in RM_rAdRjVcBMwaG one
 * question became 3 turns (docs/2026-12-26-one-question-three-turns.md).
 *
 * The guard sits between the STT plugin and the SDK. It knows when the learner spoke (the session
 * VAD, through `userSpeech`) and which audio each final covers (the plugin's `audioWindow`):
 * - a final whose audio has no learner speech is dropped (Whisper's "We'll be right back.");
 * - when a turn is committed while speech is still without a final, `complete` waits for it (up to
 *   `capMs` after that speech ends) and absorbs its finals, so they never reach the SDK and their
 *   text joins the turn being answered.
 *
 * Pure but for the timer in `complete`; `check.ts` drives it with real times and a short cap.
 */

/** The VAD reports the end of speech this late (its silence window), and the start a little late. */
export const SPEECH_SLACK_MS = 600;
/** How long after the speech ends the turn may wait for that speech's final. */
export const GATE_CAP_AFTER_SPEECH_MS = 4000;
/** No turn waits longer than this, even if the VAD never reports the end of speech. */
export const GATE_MAX_WAIT_MS = 15_000;
/** Spans and finals older than this are forgotten. */
const KEEP_MS = 120_000;

/** Learner speech by the VAD, wall-clock ms. No `endMs`: still speaking. */
export interface Span {
  startMs: number;
  endMs?: number;
}

/** The audio a final covers, wall-clock ms. */
export interface AudioWindow {
  startMs: number;
  endMs: number;
}

export type FinalVerdict = "forward" | "drop" | "absorb";

const spanEnd = (s: Span, nowMs: number) => s.endMs ?? nowMs;

/** True when the window overlaps some learner speech, each span widened by `slackMs`. */
export function hadSpeech(spans: readonly Span[], w: AudioWindow, slackMs: number, nowMs: number): boolean {
  return spans.some((s) => s.startMs - slackMs <= w.endMs && spanEnd(s, nowMs) + slackMs >= w.startMs);
}

/**
 * A span is covered when a final reaches its end and starts before it is over. The VAD's end comes
 * after its silence window (~550 ms) plus processing, so the end side gets twice the slack.
 */
export function isCovered(s: Span, finals: readonly AudioWindow[], slackMs: number, nowMs: number): boolean {
  const end = spanEnd(s, nowMs);
  return finals.some((w) => w.endMs >= end - 2 * slackMs && w.startMs <= end + slackMs);
}

/** The speech no final covers yet: still open, or ended less than `capMs` ago. */
export function uncoveredSpeech(spans: readonly Span[], finals: readonly AudioWindow[], slackMs: number, capMs: number, nowMs: number): Span[] {
  return spans.filter((s) => (s.endMs === undefined || s.endMs + capMs > nowMs) && !isCovered(s, finals, slackMs, nowMs));
}

export interface TurnGuardOptions {
  slackMs?: number;
  capMs?: number;
  maxWaitMs?: number;
  log?: (message: string) => void;
}

export class TurnGuard {
  readonly slackMs: number;
  readonly capMs: number;
  readonly maxWaitMs: number;
  readonly #log: (message: string) => void;
  /** Called with each absorbed final: the SDK never sees it, so whatever it does with a final is the caller's job. */
  onAbsorbed?: (text: string) => void;
  #spans: Span[] = [];
  /** Finals that reached the SDK or were absorbed; a dropped one covers nothing. */
  #finals: AudioWindow[] = [];
  #waiting: { spans: Span[]; texts: string[]; wake: () => void } | undefined;

  constructor(opts: TurnGuardOptions = {}) {
    this.slackMs = opts.slackMs ?? SPEECH_SLACK_MS;
    this.capMs = opts.capMs ?? GATE_CAP_AFTER_SPEECH_MS;
    this.maxWaitMs = opts.maxWaitMs ?? GATE_MAX_WAIT_MS;
    this.#log = opts.log ?? ((message) => console.log(`[turn-guard] ${message}`));
  }

  /** The session VAD: the learner started (true) or stopped (false) speaking. */
  userSpeech(speaking: boolean, atMs: number): void {
    const last = this.#spans.at(-1);
    if (speaking) {
      if (!last || last.endMs !== undefined) this.#spans.push({ startMs: atMs });
    } else if (last && last.endMs === undefined) {
      last.endMs = atMs;
    }
    this.#spans = this.#spans.filter((s) => s.endMs === undefined || s.endMs > atMs - KEEP_MS);
    this.#waiting?.wake();
  }

  /** The plugin asks before a final goes to the SDK. */
  onFinal(text: string, w: AudioWindow, nowMs: number): FinalVerdict {
    // Fail open: with no VAD span at all (no VAD, or it never fired) nothing can be judged.
    if (this.#spans.length > 0 && !hadSpeech(this.#spans, w, this.slackMs, nowMs)) return "drop";
    this.#finals = [...this.#finals.filter((f) => f.endMs > nowMs - KEEP_MS), w];
    const waiting = this.#waiting;
    if (waiting && hadSpeech(waiting.spans, w, this.slackMs, nowMs)) {
      waiting.texts.push(text);
      waiting.wake();
      this.onAbsorbed?.(text);
      return "absorb";
    }
    return "forward";
  }

  /**
   * A turn was committed. Wait while speech from before the commit has no final, then return the
   * text of the finals absorbed meanwhile ("" when there was nothing to wait for).
   */
  async complete(): Promise<{ text: string; waitedMs: number; merged: number }> {
    const t0 = Date.now();
    const pending = uncoveredSpeech(this.#spans, this.#finals, this.slackMs, this.capMs, t0);
    if (pending.length === 0) return { text: "", waitedMs: 0, merged: 0 };
    const waiting = { spans: pending, texts: [] as string[], wake: () => undefined as void };
    this.#waiting = waiting;
    try {
      for (;;) {
        const now = Date.now();
        const left = uncoveredSpeech(pending, this.#finals, this.slackMs, this.capMs, now);
        if (left.length === 0 || now - t0 >= this.maxWaitMs) break;
        // An open span has no deadline yet: wait until it closes (wake) or the overall limit.
        const deadline = Math.min(t0 + this.maxWaitMs, ...left.map((s) => (s.endMs === undefined ? Infinity : s.endMs + this.capMs)));
        if (now >= deadline) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, deadline - now);
          waiting.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
    } finally {
      this.#waiting = undefined;
    }
    const waitedMs = Date.now() - t0;
    const covered = pending.every((s) => isCovered(s, this.#finals, this.slackMs, Date.now()));
    this.#log(`waited ${waitedMs}ms, merged ${waiting.texts.length} final(s)${covered ? "" : ", gave up: speech still without a final"}`);
    return { text: waiting.texts.join(" "), waitedMs, merged: waiting.texts.length };
  }
}

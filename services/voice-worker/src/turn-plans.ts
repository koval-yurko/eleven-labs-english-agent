/**
 * The turn-taking presets: plan name → `AgentSession` `turnHandling` values. Research doc §2 Q4's
 * table, defined once in code (§10.3 point 2) so the dispatch call site passes a plan name, never
 * hand-typed numbers.
 *
 * The plan names match Vapi's (`packages/server/src/agent/vapi-assistant.ts`), so a prompt version means
 * the same thing on every provider. The values are STARTING ESTIMATES. Phase 4 tunes them against
 * the L4 replay corpus of real learner speech.
 *
 * agents-js takes milliseconds here, while the research doc's table is written in seconds.
 */
import type { voice } from "@livekit/agents";
import type { LiveKitDispatchMetadata } from "@tutor/shared/tutor/livekit-wire";

export type TurnPlan = NonNullable<LiveKitDispatchMetadata["turnPlan"]>;

type TurnHandling = NonNullable<voice.AgentSessionOptions["turnHandling"]>;

export const TURN_PLANS = {
  /**
   * Learners who stop mid-sentence to search for a word. Every LiveKit lesson runs on this one (none
   * names a plan). maxDelay is what a turn waits when the turn detector thinks the sentence goes on:
   * 4 s made mixed Russian/English answers wait the full 4 s, while real thinking pauses ended within
   * ~1.9 s of the speech (RM_Sd9LDK77XLzT, docs/2026-12-26-one-question-three-turns.md §5.3).
   */
  patient: {
    endpointing: { minDelay: 800, maxDelay: 2500 },
    interruption: { minDuration: 800, minWords: 2 },
  },
  normal: {
    endpointing: { minDelay: 500, maxDelay: 2000 },
    interruption: { minDuration: 500, minWords: 1 },
  },
  eager: {
    endpointing: { minDelay: 300, maxDelay: 1500 },
    interruption: { minDuration: 300, minWords: 0 },
  },
} as const satisfies Record<TurnPlan, TurnHandling>;

/** A lesson that names no plan gets "patient": this app's learners pause to think, and a tutor
 *  that waits a beat too long costs less than one that cuts them off. */
export const DEFAULT_TURN_PLAN: TurnPlan = "patient";

/**
 * `finalLagMs`: how long after the learner stops the STT's final transcript arrives, for an STT that
 * is slow at it (STT-A, STT-B). LiveKit's interruption assumes a fast STT, and with a slow one:
 * - `minWords` waits for words that come 1–2 s late, so the tutor talks over the learner. Here the
 *   VAD alone pauses the voice; a pause is not an interruption, and a final transcript ends it.
 * - a pause with no final within `falseInterruptionTimeout` (default 2 s) resumes the old speech,
 *   which then plays before the reply to what the learner said. Here the timeout outlasts the lag,
 *   so only speech with no words in it (noise) is resumed.
 */
export function turnHandlingFor(plan: TurnPlan | undefined, finalLagMs?: number): TurnHandling {
  const handling = TURN_PLANS[plan ?? DEFAULT_TURN_PLAN];
  if (finalLagMs === undefined) return handling;
  return {
    ...handling,
    interruption: {
      ...handling.interruption,
      minWords: 0,
      minDuration: Math.min(handling.interruption.minDuration, SLOW_STT_PAUSE_AFTER_MS),
      falseInterruptionTimeout: finalLagMs + SLOW_STT_FINAL_MARGIN_MS,
    },
  };
}

/** With a slow STT, this much learner speech pauses the tutor's voice. */
export const SLOW_STT_PAUSE_AFTER_MS = 500;
/** Added to an STT's final lag before a paused voice may resume: the lag is a median, not a bound. */
export const SLOW_STT_FINAL_MARGIN_MS = 1000;

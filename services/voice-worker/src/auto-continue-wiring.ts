/**
 * Connects an `AutoContinue` to a live `AgentSession`: what to ask for, with which context, and which
 * session events mean what. Separate from `agent.ts` so the worker and its tests run the same code.
 */
import { voice } from "@livekit/agents";
import { CONTINUE_MESSAGE, RETURN_TO_LESSON_MESSAGE } from "@tutor/shared/tutor/session";

import { AutoContinue } from "./auto-continue.ts";

/** The fallback beat between the end of a chunk and asking for the next, and the post-pause wait. */
export const CONTINUE_DELAY_MS = 400;
export const RESUME_DELAY_MS = 1500;
/** After an answer to the learner has played: their time to ask a follow-up before the lesson resumes. */
export const ANSWER_RETURN_DELAY_MS = 3000;
/** A full lesson is ~20 chunks; this only stops a tutor that never finishes. */
export const MAX_CHUNKS_IN_A_ROW = 60;

export function wireAutoContinue(
  session: voice.AgentSession,
  agent: voice.Agent,
  options: { prefetch?: boolean; log?: (message: string) => void } = {},
): AutoContinue {
  const log = options.log ?? ((m: string) => console.log(`[auto-continue] ${m}`));
  const controller = new AutoContinue({
    delayMs: CONTINUE_DELAY_MS,
    resumeDelayMs: RESUME_DELAY_MS,
    answerDelayMs: ANSWER_RETURN_DELAY_MS,
    maxRun: MAX_CHUNKS_IN_A_ROW,
    fire: (previous, afterAnswer) => {
      // A prefetch is asked for while the chunk before it is still being spoken, and that chunk
      // reaches the conversation only once it has been played out. The model must still see it, so
      // the request is handed a context that has it.
      const chatCtx = agent.chatCtx.copy();
      if (previous) {
        const last = chatCtx.items.at(-1);
        const alreadyThere =
          last?.type === "message" &&
          last.role === "assistant" &&
          (last.textContent ?? "").startsWith(previous.slice(0, 40));
        if (!alreadyThere) chatCtx.addMessage({ role: "assistant", content: previous });
      }
      return session.generateReply({ userInput: afterAnswer ? RETURN_TO_LESSON_MESSAGE : CONTINUE_MESSAGE, chatCtx });
    },
    canFire: () =>
      (session.agentState === "listening" || session.agentState === "idle") && session.userState !== "speaking",
    canPrefetch: () => session.userState !== "speaking",
    prefetch: options.prefetch,
    log,
  });
  session.on(voice.AgentSessionEventTypes.SpeechCreated, ({ speechHandle, source }) => {
    // The reply `fire` itself creates announces itself here, before `fire` returns.
    // LiveKit's reply to the learner's voice turn has audio input; every generateReply of ours (and the
    // phone's `say`) has text. `userInitiated` cannot tell them apart: it is true for both in 1.9.1.
    // A tool follow-up belongs to the reply before it.
    const answer = source === "tool_response" ? undefined : source === "generate_reply" && speechHandle.inputDetails.modality === "audio";
    if (!controller.creating) controller.speechStarted(answer);
    speechHandle.addDoneCallback((handle) => controller.speechEnded(!handle.interrupted, handle));
  });
  session.on(voice.AgentSessionEventTypes.UserStateChanged, ({ newState }) => {
    if (newState === "speaking") controller.learnerSpoke();
  });
  // A closing session refuses generateReply(); stop before the shutdown callbacks run.
  session.on(voice.AgentSessionEventTypes.Close, () => controller.dispose());
  return controller;
}

import { llm } from "@livekit/agents";
import { z } from "zod";

/**
 * `lesson_complete`: how the tutor says a chunked lesson is over.
 *
 * Two consequences, one per callback:
 *  - `onComplete`, at once: the worker keeps asking a chunked lesson for its next chunk
 *    (`auto-continue.ts`); without a signal from the tutor it would ask after the wrap-up too,
 *    forever;
 *  - `onFinished`, once the wrap-up has been heard: the lesson ends properly instead of leaving the
 *    phone connected to a tutor that will never speak again. The tool waits for the playout of the
 *    words that came before it (`RunContext.waitForPlayout`, which LiveKit documents for exactly this),
 *    and skips `onFinished` if the learner talked over the goodbye — they are still in the lesson.
 *
 * It returns nothing on purpose: LiveKit runs a follow-up reply after a tool only when the tool
 * returned something (`replyRequired: toolOutput !== undefined` in its generation code), and a
 * follow-up here would be the tutor talking after it said goodbye.
 *
 * `toolFirst` is the other order, for a model that cannot call a tool after text in the same reply
 * (Gemma 4 on vLLM: report §7.2–7.3, custom-models-inference#1). The tutor calls the tool first,
 * with no text; the tool returns an instruction, so LiveKit runs a follow-up reply, and that reply is
 * the wrap-up. The follow-up runs on the same speech handle, so `onFinished` waits for that handle to
 * be done, and is skipped if the learner talked over the goodbye.
 */
export function lessonCompleteTool(
  callbacks: { onComplete: () => void; onFinished: () => void },
  { toolFirst = false }: { toolFirst?: boolean } = {},
) {
  if (toolFirst) {
    return llm.tool({
      description:
        "Call this once, when it is time to end the lesson, BEFORE you say your closing wrap-up, and " +
        "with no other text in the same reply. It takes no arguments. After it returns, say a brief, " +
        "warm wrap-up; the lesson then ends.",
      parameters: z.object({}),
      execute: async (_args, { ctx }) => {
        callbacks.onComplete();
        ctx.speechHandle.addDoneCallback((handle) => {
          if (!handle.interrupted) callbacks.onFinished();
        });
        return "The lesson is marked complete. Now say your brief, warm closing wrap-up, and nothing after it.";
      },
    });
  }
  return llm.tool({
    description:
      "Call this once, after your closing wrap-up, to end the lesson. It takes no arguments and " +
      "nothing is said aloud for it. Never call it before the wrap-up is finished.",
    parameters: z.object({}),
    execute: async (_args, { ctx }) => {
      callbacks.onComplete();
      await ctx.waitForPlayout();
      if (!ctx.speechHandle.interrupted) callbacks.onFinished();
    },
  });
}

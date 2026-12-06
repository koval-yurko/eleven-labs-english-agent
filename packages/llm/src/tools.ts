import { z } from "zod";

/**
 * What the model sees of the tutor's 2 tools: name, description and parameters. The voice worker
 * adds what each tool does (`execute`, in its save-words-tool.ts and lesson-complete-tool.ts); the
 * eval gives them an `execute` that only records the call. One definition, so a lesson and an eval
 * send the model the same tools.
 */

/** The MCP tool's own limits, so the two paths refuse the same inputs. */
const MAX_WORDS = 50;
const MAX_WORD_LENGTH = 500;

/**
 * `add_words_to_collection`. The description is the only guard the `words-4.x` versions have: their
 * prompt is the bare podcast lesson, without `SAVE_TO_COLLECTION_CLAUSE`. It used to invite saving "a
 * word worth keeping", and in all four lessons of 2026-10-22 the tutor saved today's own items unasked,
 * heard "already present", and wrapped the lesson up as done (reports 1ea56197, dd64d531, dbd66780,
 * 06389b51). So it now carries the clause's two rules: only on request, never the lesson's own items.
 */
export const SAVE_WORDS_TOOL = {
  name: "add_words_to_collection",
  description:
    "Save English words, phrases or sentences to the learner's vocabulary collection. Use it ONLY " +
    "when the learner asks you to save or remember something. Never save anything they did not ask " +
    "for, and never save the items in today's lesson: they are already in the collection, which is " +
    "where the lesson came from. Saving does not end or advance the lesson; confirm it in a few " +
    "words and carry on teaching where you were.",
  parameters: z.object({
    words: z
      .array(z.string().min(1).max(MAX_WORD_LENGTH))
      .min(1)
      .max(MAX_WORDS)
      .describe("English words, phrases or full sentences. One entry per item."),
  }),
} as const;

/** `lesson_complete`: how the tutor says a chunked lesson is over. */
export const LESSON_COMPLETE_TOOL = {
  name: "lesson_complete",
  description:
    "Call this once, after your closing wrap-up, to end the lesson. It takes no arguments and " +
    "nothing is said aloud for it. Never call it before the wrap-up is finished.",
  parameters: z.object({}),
} as const;

/**
 * `lesson_complete` for a profile with `endLessonToolFirst` (Gemma 4 on vLLM cannot call a tool after
 * text in the same reply): the tool comes first, and its result asks for the wrap-up.
 */
export const LESSON_COMPLETE_TOOL_FIRST = {
  ...LESSON_COMPLETE_TOOL,
  description:
    "Call this once, when it is time to end the lesson, BEFORE you say your closing wrap-up, and " +
    "with no other text in the same reply. It takes no arguments. After it returns, say a brief, " +
    "warm wrap-up; the lesson then ends.",
} as const;

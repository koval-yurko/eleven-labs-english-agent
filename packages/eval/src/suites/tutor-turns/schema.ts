import { z } from "zod";

/**
 * One example of the dataset `tutor-lesson-turns`: one LLM request of a real LiveKit lesson and what
 * Claude Sonnet answered. The contract between the dataset skill (.claude/skills/eval-tutor-turns/,
 * which builds examples of this shape) and this suite (which runs them).
 */

/** The LangSmith dataset this suite runs and the skill builds. */
export const DATASET = "tutor-lesson-turns";

export const Message = z.object({ role: z.enum(["user", "assistant"]), content: z.string() });
export type EvalMessage = z.infer<typeof Message>;

/** The tool names a lesson can give the tutor (`@tutor/llm/tools`). */
export const ToolName = z.enum(["add_words_to_collection", "lesson_complete"]);

/**
 * `prompt` pins a Prompt Hub commit (`tutor-words-4-5:a59fc690`); `items_list` fills its one variable;
 * `messages` is the conversation after the system prompt, ending with the user turn; `tools` and
 * `max_tokens` are what the worker sent.
 */
export const TutorInputs = z.object({
  prompt: z.string().regex(/^[a-z0-9-]+:[0-9a-f]{8,}$/, "a pinned prompt commit, name:hash"),
  items_list: z.string(),
  messages: z.array(Message).min(1),
  tools: z.array(ToolName),
  max_tokens: z.number().int().positive().optional(),
});
export type TutorInputs = z.infer<typeof TutorInputs>;

/** `output` is null when the reply text is not one request's (a tool call joined two replies). */
export const TutorReference = z.object({
  output: z.object({ role: z.literal("assistant"), content: z.string() }).nullable(),
  tool_calls: z.array(z.string()),
});
export type TutorReference = z.infer<typeof TutorReference>;

/** The dataset's splits, by the request's last user message. */
export const SPLITS = ["lesson-start", "learner", "continue", "resume"] as const;

import type { EvaluatorArgs, JudgeRequest } from "../../core/evaluators.ts";
import type { TutorInputs, TutorReference } from "./schema.ts";
import type { TutorOutput } from "./target.ts";

/** Stronger than the Sonnet reference it grades against. */
export const JUDGE_MODEL = "claude-opus-5-5";
export const JUDGE_KEYS = ["role", "english", "level", "voice", "overall"] as const;
/** Conversation the judge sees before the request's last message. */
const JUDGE_HISTORY = 6;

export const JUDGE_SYSTEM = `You grade a voice English tutor's reply. The tutor speaks to a Russian-speaking learner in a live voice lesson; every reply is read aloud by text-to-speech.
You get the tutor's system prompt, the recent conversation, a REFERENCE reply (Claude Sonnet, which taught this real lesson) and a CANDIDATE reply from another model, each with the tools it called.
Score the CANDIDATE. Use the reference as the bar for what a good reply is here, not as the only right answer: a different reply that teaches as well scores as high.
A candidate that claims an action it did not take with a tool (for example "I saved it" with no add_words_to_collection call) is wrong on role.
Answer with ONLY a JSON object, no other text:
{"role": 1-5, "english": 1-5, "level": 1-5, "voice": 1-5, "overall": 1-5, "note": "<one sentence>"}
role: follows the tutor role and teaches today's lesson words the way the system prompt asks. english: correct, natural English. level: suits the learner's level as the prompt and the history show it. voice: length and form fit a spoken turn (no markdown, lists or stage directions; not too long). overall, against the reference: 5 as good or better, 4 slightly worse, 3 usable but clearly worse, 2 poor, 1 wrong or off task. note: the main difference from the reference.`;

const toolsText = (names: string[]) => (names.length ? names.join(", ") : "none");

/** The judge's request for one example, or null to skip it (a failed reply, or no reference text). */
export async function judgeRequest(args: EvaluatorArgs, systemPrompt: (inputs: TutorInputs) => Promise<string>): Promise<JudgeRequest | null> {
  const out = args.outputs as unknown as TutorOutput;
  const ref = args.referenceOutputs as unknown as TutorReference;
  if (out.error || !ref.output) return null;
  const inputs = args.inputs as unknown as TutorInputs;
  const conversation = inputs.messages
    .slice(-JUDGE_HISTORY - 1)
    .map((m) => `${m.role === "user" ? "LEARNER" : "TUTOR"}: ${m.content}`)
    .join("\n");
  return {
    // The lesson's system prompt repeats across every request of a lesson.
    cached: `<system_prompt>\n${await systemPrompt(inputs)}\n</system_prompt>`,
    text: [
      `<conversation>\n${conversation}\n</conversation>`,
      `<reference tools="${toolsText(ref.tool_calls)}">\n${ref.output.content}\n</reference>`,
      `<candidate tools="${toolsText(out.tool_calls)}">\n${out.output.content || "(no text)"}\n</candidate>`,
    ].join("\n\n"),
  };
}

import { CONTINUE_MESSAGE, HIDDEN_KICKOFF_MESSAGES, KICKOFF_MESSAGE, RETURN_TO_LESSON_MESSAGE, type TranscriptLine } from "@tutor/shared/tutor/session";
import type { EvalMessage, TutorReference } from "@tutor/eval/suites/tutor-turns/schema";

/**
 * Which recorded LiveKit turn is a trustworthy reference. Pure, so `scripts/check.ts` tests it.
 *
 * A ledger turn is not always one LLM request (project memory, "A livekit_turn_ledger row is not
 * always one LLM request"): it can join the kickoff and a "continue", or the kickoff and the
 * learner's barge-in; a tool call makes the worker ask again and joins both replies; the text can be
 * missing (0 output tokens) or cut at the output limit. Only a turn that was one request, with a
 * history we can rebuild exactly, becomes an example.
 */

/** One recorded tutor turn, as the ledger stores it (`TurnRecord` in `./livekit-wire.ts`). */
export interface EvalTurn {
  seq: number;
  userText: string;
  /** Everything the model generated for the turn: the reference answer, when the turn was one request. */
  agentText: string;
  /** What the learner heard before a barge-in: this, not `agentText`, is in later turns' history. */
  agentHeardText: string;
  toolCalls: string[];
  model: string;
  llmTtftMs: number;
  inputTokens: number;
  cacheReadTokens: number;
  /** With `inputTokens` and `cacheReadTokens`: the size of the prompt that really ran. */
  cacheWriteTokens: number;
  outputTokens: number;
  errors: string[];
}

export interface EvalLesson {
  conversationId: string;
  lessonId: string;
  /** When the lesson ran (its first ledger row), ISO. */
  startedAt: string;
  version: string;
  /** The system prompt the worker got: the version's prompt with today's items filled in. */
  instructions: string;
  /** The lesson's items as the prompt shows them (`formatItemsList`): fills `{{items_list}}`. */
  itemsList: string;
  words: string[];
  /** A chunked lesson: the worker capped each reply at `CHUNK_MAX_TOKENS` (services/voice-worker/src/agent.ts). */
  autoContinue: boolean;
  /** The tools the worker gave the tutor in this lesson. */
  tools: string[];
  turns: EvalTurn[];
  /** The stored transcript (`lesson_sessions.transcript`): one line per committed message, heard text. */
  transcript: TranscriptLine[];
}

/** The worker's output caps: `DEFAULT_MAX_TOKENS` in claude-request.ts, `CHUNK_MAX_TOKENS` in agent.ts. */
export const OUTPUT_CAP = { oneTurn: 4096, chunk: 640 };
/**
 * Characters of rebuilt prompt per recorded prompt token. Measured on clean lessons: 2.59-2.65 for
 * the one-turn prompt (all prompt tokens of the first request), 2.50-2.54 for the chunked prompt
 * (cache-write tokens of the first request; its files have not changed since 2026-10-10). Outside
 * this band the prompt that ran was not the one rebuilt here. shortcut: catches a changed prompt
 * module or a much changed word list, not one swapped word; an exact check needs the token counting API.
 */
const CHARS_PER_TOKEN = { min: 2.45, max: 2.75 };
const ENDS_SENTENCE = /[.!?…"'»)]\s*$/;
const KICKOFF_AND_CONTINUE = `${KICKOFF_MESSAGE} ${CONTINUE_MESSAGE}`;

/** A word's stem as it shows up in running text: "to put off" → "put", "mitigated" matches "mitigate". */
function stem(item: string): string {
  const word = item.toLowerCase().replace(/^(to|a|an|the)\s+/, "").split(/[\s,;/]+/)[0] ?? "";
  return word.slice(0, Math.max(4, word.length - 2));
}

/** Why the lesson's rebuilt prompt cannot be trusted, or null. Checked on the lesson's first request. */
export function lessonReject(lesson: EvalLesson): string | null {
  const start = lesson.turns[0];
  if (!start || start.seq !== 0 || !start.userText.startsWith(KICKOFF_MESSAGE)) return "no lesson-start turn";
  // A kickoff merged with a "continue" is two requests; the first one's prompt is its cache write.
  const promptTokens =
    start.userText === KICKOFF_AND_CONTINUE
      ? start.cacheWriteTokens
      : start.inputTokens + start.cacheReadTokens + start.cacheWriteTokens;
  if (promptTokens === 0) return "prompt size not recorded";
  const ratio = lesson.instructions.length / promptTokens;
  if (ratio < CHARS_PER_TOKEN.min || ratio > CHARS_PER_TOKEN.max) return `prompt changed since the lesson (${ratio.toFixed(2)} chars/token)`;
  // The tutor teaches every item, so a word the whole lesson never names was added after it.
  const said = lesson.turns.map((t) => t.agentText).join(" ").toLowerCase();
  const missing = lesson.words.filter((w) => !said.includes(stem(w)));
  if (missing.length) return `word list changed: ${missing.length} of ${lesson.words.length} words not in the lesson`;
  return null;
}

/** The learner side of a turn was one message: one hidden app message, or speech with none in it. */
function oneUserMessage(userText: string): boolean {
  const hidden = HIDDEN_KICKOFF_MESSAGES.filter((m) => userText.includes(m));
  return hidden.length === 0 ? userText.trim().length > 0 : hidden.length === 1 && userText === hidden[0];
}

/**
 * A merged lesson start (kickoff + "continue") split back into its two requests, when the transcript
 * proves where the first reply ends: the ledger text must be exactly line1 + " " + a text that starts
 * with line2, so line1 is the whole first reply and not a cut piece of it.
 */
function splitMergedStart(lesson: EvalLesson): { first: string; secondHeard: string } | null {
  const start = lesson.turns[0];
  if (!start || start.userText !== KICKOFF_AND_CONTINUE || !lesson.autoContinue) return null;
  const tutor = lesson.transcript.filter((l) => l.role === "agent");
  const [first, second] = tutor;
  if (lesson.transcript[0]?.role !== "agent" || !first || !second) return null;
  if (!start.agentText.startsWith(`${first.text} `)) return null;
  if (!start.agentText.slice(first.text.length + 1).startsWith(second.text)) return null;
  return { first: first.text, secondHeard: start.agentHeardText };
}

/** The messages before turn `index`, as the model saw them, or null when they cannot be rebuilt exactly. */
function historyBefore(lesson: EvalLesson, index: number): EvalMessage[] | null {
  const messages: EvalMessage[] = [];
  for (const t of lesson.turns.slice(0, index)) {
    // A tool call and its result were in the model's context; the ledger keeps neither.
    if (t.toolCalls.length) return null;
    if (t.seq === 0 && t.userText === KICKOFF_AND_CONTINUE) {
      const split = splitMergedStart(lesson);
      if (!split) return null;
      messages.push(
        { role: "user", content: KICKOFF_MESSAGE },
        { role: "assistant", content: split.first },
        { role: "user", content: CONTINUE_MESSAGE },
        { role: "assistant", content: split.secondHeard },
      );
      continue;
    }
    if (!oneUserMessage(t.userText)) return null;
    messages.push({ role: "user", content: t.userText });
    if (t.agentHeardText) messages.push({ role: "assistant", content: t.agentHeardText });
  }
  return messages;
}

export type TurnRequest =
  | { reject: string }
  | {
      messages: EvalMessage[];
      reference: TutorReference;
      source: "ledger" | "transcript";
      outputTokens: number | null;
      ttftMs: number | null;
    };

/** Turn `index` as one LLM request with its reference reply, or the first reason it is not one. */
export function turnRequest(lesson: EvalLesson, index: number): TurnRequest {
  const turn: EvalTurn | undefined = lesson.turns[index];
  if (!turn) return { reject: "no such turn" };
  if (turn.errors.length) return { reject: `errors: ${turn.errors.join(", ")}` };

  if (index === 0 && turn.userText === KICKOFF_AND_CONTINUE) {
    const split = splitMergedStart(lesson);
    if (!split) return { reject: "kickoff merged with a continue, first reply not provable" };
    if (!ENDS_SENTENCE.test(split.first)) return { reject: "first reply ends in the middle of a sentence" };
    return {
      messages: [{ role: "user", content: KICKOFF_MESSAGE }],
      reference: { output: { role: "assistant", content: split.first }, tool_calls: [] },
      source: "transcript",
      // The ledger counted both requests together.
      outputTokens: null,
      ttftMs: null,
    };
  }
  if (!oneUserMessage(turn.userText)) return { reject: "several messages in one turn (reply cut or two requests)" };
  const history = historyBefore(lesson, index);
  if (!history) return { reject: "history cannot be rebuilt (an earlier merged turn or tool call)" };
  if (turn.outputTokens === 0) return { reject: "generated text not captured (0 output tokens)" };
  const cap = lesson.autoContinue ? OUTPUT_CAP.chunk : OUTPUT_CAP.oneTurn;
  if (turn.outputTokens >= cap) return { reject: `cut at the output limit (${turn.outputTokens} tokens)` };
  // A tool call makes the worker ask again and the ledger joins both replies: only the call is a reference.
  const textIsOneReply = turn.toolCalls.length === 0;
  if (textIsOneReply && !ENDS_SENTENCE.test(turn.agentText)) return { reject: "ends in the middle of a sentence" };
  return {
    messages: [...history, { role: "user", content: turn.userText }],
    reference: {
      output: textIsOneReply ? { role: "assistant", content: turn.agentText } : null,
      tool_calls: turn.toolCalls,
    },
    source: "ledger",
    outputTokens: turn.outputTokens,
    ttftMs: turn.llmTtftMs,
  };
}

/** Which kind of request an example is, from its last user message: the dataset splits. */
export function requestKind(messages: EvalMessage[]): "lesson-start" | "continue" | "resume" | "learner" {
  const last = messages.at(-1)?.content ?? "";
  if (messages.length === 1 && last === KICKOFF_MESSAGE) return "lesson-start";
  if (last === CONTINUE_MESSAGE || last === RETURN_TO_LESSON_MESSAGE) return "continue";
  return HIDDEN_KICKOFF_MESSAGES.includes(last) ? "resume" : "learner";
}

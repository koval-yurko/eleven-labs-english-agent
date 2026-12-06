import { createHash } from "node:crypto";

import type { MirroredExample } from "@tutor/eval/core/dataset";
import type { TutorInputs, TutorReference } from "@tutor/eval/suites/tutor-turns/schema";

import type { VersionPrompt } from "./prompts.ts";
import { lessonReject, OUTPUT_CAP, requestKind, turnRequest, type EvalLesson } from "./rules.ts";

export type TutorExample = MirroredExample & { inputs: TutorInputs; outputs: TutorReference };

/**
 * Lessons → examples of the `tutor-turns` suite's schema, one per trustworthy turn, with the count of
 * every reason a lesson or turn was left out. The same request twice (a lesson repeated with the same
 * words, or two versions that share one prompt text) is kept once, the newest: lessons come newest
 * first, and the hash is on what the model gets, not on names.
 */
export function buildExamples(lessons: (EvalLesson & { prompt: VersionPrompt })[]): { examples: TutorExample[]; reasons: Map<string, number> } {
  const examples: TutorExample[] = [];
  const seen = new Set<string>();
  const reasons = new Map<string, number>();
  const count = (reason: string, n = 1) => reasons.set(reason, (reasons.get(reason) ?? 0) + n);

  for (const lesson of lessons) {
    const rejected = lessonReject(lesson);
    if (rejected) {
      count(`lesson: ${rejected.replace(/\(.*\)|:.*/, "").trim()}`, lesson.turns.length);
      continue;
    }
    for (const [index, turn] of lesson.turns.entries()) {
      const request = turnRequest(lesson, index);
      if ("reject" in request) {
        count(request.reject.replace(/\(\d+ tokens\)|: .*/, "").trim());
        continue;
      }
      const inputs: TutorInputs = {
        prompt: lesson.prompt.ref,
        items_list: lesson.itemsList,
        messages: request.messages,
        tools: lesson.tools as TutorInputs["tools"],
        ...(lesson.autoContinue ? { max_tokens: OUTPUT_CAP.chunk } : {}),
      };
      const hash = createHash("sha256").update(JSON.stringify([lesson.instructions, inputs.messages, inputs.tools, inputs.max_tokens])).digest("hex");
      if (seen.has(hash)) {
        count("same request as a newer lesson");
        continue;
      }
      seen.add(hash);
      examples.push({
        inputs,
        outputs: request.reference,
        split: requestKind(request.messages),
        metadata: {
          key: `${lesson.conversationId}#${turn.seq}`,
          conversation_id: lesson.conversationId,
          seq: turn.seq,
          version: lesson.version,
          started_at: lesson.startedAt,
          words: lesson.words,
          reference_model: turn.model,
          reference_source: request.source,
          output_tokens: request.outputTokens,
          ttft_ms: request.ttftMs,
        },
      });
    }
  }
  return { examples, reasons };
}

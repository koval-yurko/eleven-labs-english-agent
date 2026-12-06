import { fill } from "@tutor/eval/core/prompts";
import { formatItemsList, sanitizeTranscript, type TutorItem } from "@tutor/shared/tutor/session";
import type { TurnRecord } from "@tutor/shared/tutor/livekit-wire";

import { ownedRows, type Db } from "./db.ts";
import type { VersionPrompt } from "./prompts.ts";
import type { EvalLesson } from "./rules.ts";

type WordDetails = TutorItem["details"];
interface LessonRow {
  id: string;
  lesson_items: { position: number; words: { text: string; details: WordDetails } | null }[];
}

/**
 * Supabase returns at most 1000 rows per request (PostgREST max_rows). shortcut: one read of every
 * ledger row of the owner, refused at the limit (about 70 lessons) instead of paging; page it then.
 */
const LEDGER_ROWS = 1000;

async function rows<T>(query: PromiseLike<{ data: unknown; error: { message: string } | null }>, what: string): Promise<T> {
  const { data, error } = await query;
  if (error) throw new Error(`${what}: ${error.message}`);
  return data as T;
}

/**
 * Real LiveKit lessons of one learner, newest first, each with the prompt version it ran (read from
 * the Prompt Hub). A conversation without a LiveKit session, lesson or synced prompt is skipped,
 * with the reason. Read only; every query is owner-scoped through `ownedRows`.
 */
export async function loadLiveKitLessons(
  db: Db,
  owner: string,
  promptOf: (version: string) => Promise<VersionPrompt | null>,
): Promise<{ lessons: (EvalLesson & { prompt: VersionPrompt })[]; skipped: string[] }> {
  const ledger = await rows<{ conversation_id: string; created_at: string }[]>(
    ownedRows(db, "livekit_turn_ledger", owner, "conversation_id, created_at").order("created_at", { ascending: false }).limit(LEDGER_ROWS),
    "livekit_turn_ledger",
  );
  if (ledger.length >= LEDGER_ROWS) {
    throw new Error(`livekit_turn_ledger: ${ledger.length} rows, the read limit; older lessons would be dropped without notice. Page this read.`);
  }
  const startedAt = new Map<string, string>();
  for (const r of ledger) startedAt.set(r.conversation_id, r.created_at);
  const conversationIds = [...startedAt.keys()];

  const sessions = await rows<{ conversation_id: string; lesson_id: string; agent_version: string; transcript: unknown }[]>(
    ownedRows(db, "lesson_sessions", owner, "conversation_id, lesson_id, agent_version, transcript").in("conversation_id", conversationIds),
    "lesson_sessions",
  );
  const sessionOf = new Map(sessions.map((s) => [s.conversation_id, s]));

  const lessons: (EvalLesson & { prompt: VersionPrompt })[] = [];
  const skipped: string[] = [];
  for (const conversationId of conversationIds) {
    const session = sessionOf.get(conversationId);
    const prompt = session ? await promptOf(session.agent_version) : null;
    if (!session || !prompt?.liveKit) {
      skipped.push(`${conversationId.slice(0, 8)}: no lesson_sessions row, or not a LiveKit version in the Prompt Hub (run pnpm sync:prompts)`);
      continue;
    }
    // The same read as the server's getLesson: active items in order, with their enrichment.
    const lesson = await rows<LessonRow | null>(
      ownedRows(db, "lessons", owner, "id, lesson_items(position, removed_at, words(text, details))")
        .eq("id", session.lesson_id)
        .is("deleted_at", null)
        .is("lesson_items.removed_at", null)
        .order("position", { referencedTable: "lesson_items", ascending: true })
        .maybeSingle(),
      "lessons",
    );
    if (!lesson) {
      skipped.push(`${conversationId.slice(0, 8)}: lesson deleted`);
      continue;
    }
    const items: TutorItem[] = lesson.lesson_items.flatMap((i) => (i.words ? [{ text: i.words.text, details: i.words.details ?? null }] : []));
    const turns = await rows<{ record: TurnRecord }[]>(
      ownedRows(db, "livekit_turn_ledger", owner, "record").eq("conversation_id", conversationId).order("seq", { ascending: true }),
      "livekit_turn_ledger",
    );
    const itemsList = formatItemsList(items);
    lessons.push({
      prompt,
      conversationId,
      lessonId: lesson.id,
      // The ledger's first batch: within seconds of the lesson start.
      startedAt: startedAt.get(conversationId)!,
      version: prompt.version,
      // Today's lesson items, not the list the phone sent at dispatch (not stored): `lessonReject`
      // drops a lesson whose word list changed since.
      instructions: fill(prompt.template, { items_list: itemsList }),
      itemsList,
      words: items.map((i) => i.text),
      autoContinue: prompt.autoContinue,
      // Every dispatched lesson has a grant, so it had the saving tool (services/voice-worker/src/agent.ts).
      tools: ["add_words_to_collection", ...(prompt.autoContinue ? ["lesson_complete"] : [])],
      transcript: sanitizeTranscript(session.transcript),
      turns: turns.map(({ record: t }) => ({
        seq: t.seq,
        userText: t.userText,
        agentText: t.agentText,
        agentHeardText: t.agentHeardText,
        toolCalls: t.toolCalls,
        model: t.model,
        llmTtftMs: t.llmTtftMs,
        inputTokens: t.inputTokens,
        cacheReadTokens: t.cacheReadTokens,
        cacheWriteTokens: t.cacheWriteTokens,
        outputTokens: t.outputTokens,
        errors: t.errors,
      })),
    });
  }
  return { lessons, skipped };
}

import type { CorrectResponse } from "@tutor/shared/api";

import { withBearer } from "../../../../lib/auth/bearer";
import { json, preflight } from "../../../../lib/http";
import { correctSpelling } from "@tutor/server/spelling";

export const OPTIONS = preflight;

/**
 * `GET /api/v2/lexicon/correct?q=…` — the spelling fix for one word, or `{ correction: null }`.
 *
 * For the lesson screen, whose add goes through the offline outbox: the op carries the text, so the
 * text has to be fixed BEFORE the op exists. The collection screen does not call this — its
 * `POST /api/v2/lesson-items` corrects on the server. docs/2026-12-05-add-word-typo-correction.md.
 *
 * Bearer-scoped like `suggest`: the row's `wordId` is a join against the caller's own collection.
 * Any input it cannot correct (a phrase, too short, unknown) is a 200 with `null`, not an error.
 */
export const GET = withBearer(async (req, ownerId) => {
  const text = new URL(req.url).searchParams.get("q") ?? "";
  const fix = text.trim() ? await correctSpelling(ownerId, text) : null;
  const body: CorrectResponse = {
    correction: fix
      ? { key: fix.key, text: fix.text, level: fix.level, ru: fix.ru, wordId: fix.wordId }
      : null,
  };
  return json(body);
});

// One-off sweep: fix misspelled words already in the collection, with the same rule the add paths
// now apply (src/spelling.ts). docs/2026-12-05-add-word-typo-correction.md.
//
// Usage:
//   pnpm fix:spelling:plan                 list every word the rule would change; writes nothing
//   pnpm fix:spelling                      apply
//   pnpm fix:spelling --skip=lora,kline    leave these words as they are
//
// Per word, in one transaction:
//   - the fixed spelling is not in the collection yet → rename the word, and clear its level and
//     details (they describe the misspelling), so `pnpm level:items` / `pnpm enrich:words` redo them;
//   - the fixed spelling IS already a word → merge: move the lesson links onto it (a lesson that has
//     both keeps one active link; the other is soft-removed, so practice history survives), add the
//     popularity plus one (meeting the misspelling was meeting the word), then delete the misspelling.
//
// Requires SUPABASE_DB_URL (the transaction) and the service-role env (the `similar_words` RPC).

import { join } from "node:path";
import process from "node:process";
import dotenv from "dotenv";
import { ENV_HOME } from "./env-home.mjs";
import { connectLexiconDb, hasLexiconDbEnv, LEXICON_DB_ENV_HELP } from "../src/lexicon-db";
import { correctSpelling } from "../src/spelling";

for (const file of [".env.local", ".env"])
  dotenv.config({ path: join(ENV_HOME, file), quiet: true });

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const skip = new Set(
  (argv.find((a) => a.startsWith("--skip="))?.slice("--skip=".length) ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);

if (!hasLexiconDbEnv()) {
  console.error(LEXICON_DB_ENV_HELP);
  process.exit(1);
}

type WordRow = { id: string; owner_id: string | null; text: string; popularity: number };

const db = await connectLexiconDb();
try {
  const { rows: words } = await db.query<WordRow>(
    "select id, owner_id, text, popularity from words order by owner_id, text",
  );
  console.log(`▶ fix:spelling${dryRun ? "  (dry run)" : ""} — checking ${words.length} words`);

  const plan: { word: WordRow; to: string; mergeInto: string | null }[] = [];
  for (const word of words) {
    const fix = await correctSpelling(word.owner_id, word.text);
    if (!fix || skip.has(word.text.toLowerCase())) continue;
    // `wordId` is the owner's existing word with the fixed spelling, if there is one.
    plan.push({ word, to: fix.text, mergeInto: fix.wordId });
  }

  for (const p of plan) {
    console.log(
      `  ${p.word.text} → ${p.to}${p.mergeInto ? "   (merge: already in the collection)" : ""}`,
    );
  }
  console.log(`  ${plan.length} to fix`);

  if (dryRun || plan.length === 0) {
    console.log(dryRun ? "\n✅ dry run — nothing written." : "\n✅ nothing to fix.");
    process.exit(0);
  }

  for (const { word, to, mergeInto } of plan) {
    await db.query("begin");
    try {
      if (!mergeInto) {
        await db.query(
          `update words
              set text = $2, level = null, level_source = null, level_at = null,
                  details = null, details_at = null, details_version = null, updated_at = now()
            where id = $1`,
          [word.id, to],
        );
      } else {
        // A lesson holding both: keep the correct word's link, soft-remove the misspelling's.
        await db.query(
          `update lesson_items set removed_at = now()
            where word_id = $1 and removed_at is null
              and lesson_id in (select lesson_id from lesson_items
                                 where word_id = $2 and removed_at is null)`,
          [word.id, mergeInto],
        );
        await db.query("update lesson_items set word_id = $2 where word_id = $1", [
          word.id,
          mergeInto,
        ]);
        await db.query(
          "update words set popularity = popularity + $2 + 1, updated_at = now() where id = $1",
          [mergeInto, word.popularity],
        );
        await db.query("delete from words where id = $1", [word.id]);
      }
      await db.query("commit");
    } catch (err) {
      await db.query("rollback");
      throw new Error(`${word.text} → ${to}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.log(`\n✅ fixed ${plan.length}. Now run: pnpm level:items && pnpm enrich:words`);
} finally {
  await db.end();
}

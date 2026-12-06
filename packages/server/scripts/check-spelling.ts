// Assert-based check of the spelling rule in src/spelling.ts.
// docs/2026-12-05-add-word-typo-correction.md.
//
// Usage:
//   pnpm check:spelling          offline: the distance and the rule on fixed candidate sets
//   pnpm check:spelling --live   also asks the live `similar_words` RPC (needs services/api/.env)

import assert from "node:assert/strict";
import { join } from "node:path";
import process from "node:process";
import dotenv from "dotenv";
import { ENV_HOME } from "./env-home.mjs";
import {
  chooseCorrection,
  correctSpelling,
  fuzzySuggest,
  rankSuggestions,
  weightedDistance,
  type SpellingCandidate,
} from "../src/spelling";

const word = (key: string, zipf: number): SpellingCandidate => ({
  key,
  text: key,
  level: null,
  ru: [],
  wordId: null,
  zipf,
});

// ── distance ───────────────────────────────────────────────────────────────────────────────────
assert.equal(
  weightedDistance("interigate", "interrogate", 2),
  1,
  "missing double + vowel = 0.5 + 0.5",
);
assert.equal(weightedDistance("recieve", "receive", 2), 1, "a swap is one edit");
assert.equal(weightedDistance("seperate", "separate", 2), 0.5, "vowel for vowel is half");
assert.equal(weightedDistance("ocasion", "occasion", 2), 0.5, "missing double letter is half");
assert.equal(weightedDistance("ubiquitos", "ubiquitous", 2), 1);
assert.equal(weightedDistance("same", "same", 2), 0);
assert.ok(weightedDistance("cat", "elephant", 2) > 2, "capped");

// ── the correction rule (zipfs as in the live lexicon) ────────────────────────────────────────
const fix = (typedKey: string, typedZipf: number | null, candidates: SpellingCandidate[]) =>
  chooseCorrection({ typedKey, typedZipf, typedHeadword: false, candidates })?.key ?? null;

assert.equal(
  fix("interigate", null, [
    word("interrogate", 2.9),
    word("interstate", 3.99),
    word("intricate", 3.55),
  ]),
  "interrogate",
);
assert.equal(fix("recieve", 2.75, [word("receive", 4.85), word("relieve", 3.77)]), "receive");
assert.equal(
  fix("definately", 2.87, [word("definitely", 4.96), word("defiantly", 3.2)]),
  "definitely",
);
// Real words survive the frequency gate…
assert.equal(fix("went", 5.5, [word("want", 6.04), word("west", 5.29)]), null, "went is a word");
assert.equal(fix("walked", 4.67, [word("walker", 4.42)]), null, "walked is a word");
// …and an unclear winner is not guessed.
assert.equal(fix("cats", 4.46, [word("cast", 4.79), word("cat", 4.78), word("rats", 4.05)]), null);
// Never: a headword, a phrase, non-Latin text.
assert.equal(
  chooseCorrection({
    typedKey: "receive",
    typedZipf: 4.85,
    typedHeadword: true,
    candidates: [word("relieve", 3.77)],
  }),
  null,
);
assert.equal(fix("put up wiht", null, [word("put up with", 4)]), null);
assert.equal(fix("привет", null, [word("privet", 3)]), null);

// ── fuzzy dropdown ranking ─────────────────────────────────────────────────────────────────────
const ranked = rankSuggestions(
  "interiga",
  [
    word("interior", 4.55),
    word("interim", 4),
    word("interrogate", 2.9),
    word("interrogation", 3.3),
    word("banana", 5),
  ],
  8,
).map((c) => c.key);
assert.deepEqual(ranked.slice(0, 2).sort(), ["interrogate", "interrogation"]);
assert.ok(!ranked.includes("banana"));

console.log("✅ spelling: offline checks pass");

// ── live ───────────────────────────────────────────────────────────────────────────────────────
if (process.argv.includes("--live")) {
  for (const file of [".env.local", ".env"])
    dotenv.config({ path: join(ENV_HOME, file), quiet: true });
  const expected: Record<string, string | null> = {
    interigate: "interrogate",
    ubiquitos: "ubiquitous",
    recieve: "receive",
    definately: "definitely",
    recomend: "recommend",
    seperate: "separate",
    went: null,
    walked: null,
    cats: null,
    "put up with": null,
  };
  for (const [typed, want] of Object.entries(expected)) {
    const got = (await correctSpelling(null, typed))?.text ?? null;
    console.log(`  ${typed.padEnd(12)} → ${got ?? "(as typed)"}`);
    assert.equal(got, want, typed);
  }
  for (const typed of ["interig", "interiga", "interigate"]) {
    const rows = await fuzzySuggest("check-spelling", typed, 8);
    console.log(`  dropdown ${typed.padEnd(11)} ${rows.map((r) => r.text).join(", ")}`);
  }
  const top = (await fuzzySuggest("check-spelling", "interigate", 8))[0]?.text;
  assert.equal(top, "interrogate");
  console.log("✅ spelling: live checks pass");
}

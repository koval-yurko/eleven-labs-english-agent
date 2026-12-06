# Add word — typo-tolerant search and on-the-fly spelling correction

**Date:** 2026-12-05
**Scope:** the two add-word fields on **mobile**: `AddWordForm` in
`apps/mobile/src/app/lesson-items/index.tsx` (the collection) and `addWordToLesson` in
`apps/mobile/src/app/lessons/[id]/index.tsx` (a lesson). Backend: `services/api` over
`packages/server`, plus one migration.
**Status:** **built and live 2026-12-05** (see §6 for what changed during the build). The numbers come from
`packages/server/scripts/lexicon/typo-eval.mjs` (offline, seeded, no database).

## The ask

1. When I type a word with a mistake, the search still finds the closest words.
2. When I submit a word with a mistake, the app fixes it on the fly. The database stores the fixed
   word, and I work with that word.

## The headline

- **Ask 1 is easy and safe.** A typo-tolerant fallback finds the right word in the top 8 for
  **99.6%** of whole words with one slip, and for **76%** of half-typed words with one slip.
  It runs only when the exact prefix search returns nothing, so it cannot bury a correct match.
- **Learners misspell by sound, so sound slips must cost less.** `interigate` is 2 plain edits
  from `interrogate`, so a plain rule cannot fix it. A weighted distance (§2.3) counts a wrong
  vowel and a missing double letter as half an edit each. Then `interigate → interrogate` is 1,
  and 80.7% of such two-slip words are fixed. With plain edits, 0.3% are fixed.
- **Ask 2 is safe only with a frequency gate.** The lexicon (53k headwords) has **no inflected
  forms**: `went`, `walked`, `cats` and `tweeted` are not in it. A lexicon-only corrector changes
  `went → want`, `walked → walker` and `cats → cast`. Measured on 500 real English words that the
  lexicon does not have, a naive rule rewrites **55.6%** of them. That is silent data loss.
- **The fix is a second word list: wordfreq.** The lexicon was built from wordfreq (it is in
  `ATTRIBUTION.md`), and wordfreq knows inflections. With the proposed rule (§2.3), real words are
  changed **2.6%** of the time (mostly junk tokens such as `anda`, `xtra`, `kline`). One-slip typos
  are fixed **83.6%** of the time, with **94.6%** precision.
- **95% precision means 1 correction in 20 is wrong.** So the learner must see each correction and
  be able to undo it with one tap. "On the fly" stays true: the corrected word is saved first, and
  undo is the exception.

---

## §1 What exists today

```text
 mobile Autocomplete (both screens)
   │ ≥2 chars · debounce
   ▼
 fetchSuggestions (apps/mobile/src/lib/suggestions.ts)
   │ fetch the whole 2-char bucket once, then narrow it locally per keystroke
   ▼
 GET /api/v2/lexicon/suggest → suggest_words RPC (0013)
   └─ lexicon WHERE key LIKE 'ub%' ORDER BY single-first, zipf DESC   — prefix only
 tap a row → fills the field (an owned row opens the word)

 Add, collection screen:  POST /api/v2/lesson-items → addWord → resolve_words → words row
 Add, lesson screen:      buildAddItemsOp → outbox → postOp → resolve_words → words + lesson_items
 Other writers:           voice (LiveKit collection-items), MCP add_words → addWords → resolve_words
```

What the learner sees today when they misspell:

- The dropdown says "Not in the dictionary — you can still add it." for `ubiquitos`, because no
  lexicon key starts with `ubiquitos`.
- **Add** stores `ubiquitos` as typed. The enrichment job then asks the LLM for details of a word
  that does not exist.

The autocomplete design doc deferred this on purpose: D5 "No fuzzy matching in v1" and §9
(`docs/2026-08-15-word-autocomplete-suggestions.md`). This document is that deferred feature.

---

## §2 Measurements

Run: see the header of `packages/server/scripts/lexicon/typo-eval.mjs` (needs `uv` and the
`wordfreq` Python package; a few minutes). "Slip" means one realistic error: a missing letter, an
extra neighbour key, a wrong neighbour key, two letters swapped, a doubled or undoubled letter, or
a wrong vowel. Test words: single lexicon words, 4+ letters, zipf 2.5–6 (the band a learner adds).

### 2.1 Search (ask 1)

| Input                                      | Right word is #1 | Right word in top 8 |
| ------------------------------------------ | ---------------: | ------------------: |
| Whole word, 1 slip                         |             ~90% |           **99.6%** |
| Whole word, 2 sound slips (`interigate`)   |                — |          **100.0%** |
| Half-typed word, 1 slip, prefix search = ∅ |            33.6% |           **76.5%** |

Ranking: the weighted distance of §2.3, then zipf. A trigram-only ranking (what `pg_trgm`
similarity gives) was worse: 81% top-1 and 93% top-8 on whole words. So trigrams are good to
**find candidates** and bad to **rank** them.

In **79%** of the half-typed cases, the first two characters are still right. Those cases could be
served from the bucket the client already holds. The other 21% need the server.

### 2.2 Correction (ask 2)

Three test sets: 500 one-slip typos of lexicon words; 300 two-slip "sound" typos (a wrong vowel
plus a missing double letter, like `interigate`); and 500 real wordfreq words (zipf 2.5–5.5) that
the lexicon does not have. The last set is what a corrector must not touch.

| Rule                                              | 1 slip fixed | Precision | Sound slips fixed | Real words changed |
| ------------------------------------------------- | -----------: | --------: | ----------------: | -----------------: |
| Plain OSA, nearest word at distance 1 (first run) |        83.4% |     83.6% |                 — |          **55.6%** |
| Plain OSA + both gates, margin 2.5                |        79.4% |     94.3% |          **0.3%** |               1.2% |
| Weighted + both gates, margin 2.5                 |        83.0% |     94.5% |             80.7% |               1.0% |
| **Weighted + both gates, margin 2 (proposed)**    |    **83.6%** | **94.6%** |         **80.7%** |           **2.6%** |
| Weighted + both gates, margin 1.5                 |        84.0% |     94.2% |             80.7% |               5.8% |

Real words the proposed rule still changes: `anda → and`, `xtra → extra`, `kline → line`,
`vaca → vice`, `forking → working`. The undo button (§3.3) exists for these.

Why both gates:

- **Frequency margin** answers "is the typed text a real word?". wordfreq lists inflections
  (`went` = 5.5, `walked` = 4.67), so they survive. wordfreq also lists common misspellings
  (`recieve` = 2.75, `definately` = 2.87). A plain "is it in wordfreq?" check would keep them. The
  margin catches them: `receive` = 4.85 is 2.1 higher than `recieve`.
- **Ambiguity margin** answers "is there one clear fix?". `cats` is 1 edit from `cast`, `cat`,
  `rats` and `bats`. When two candidates at the same distance are within 1 zipf, do not guess.

Why margin 2, not 2.5: at 2.5, `recieve`, `definately` and `recomend` stay as typed, because
wordfreq lists them at 2.7–2.9. These are the misspellings learners make most. Margin 2 fixes them
for 1.6 points more real words changed. Below 2, plurals start to go (`rests → rest`).

### 2.3 The weighted distance, and `interigate`

Plain OSA counts `interigate → interrogate` as 2 edits: a missing `r` and `i` for `o`. Learners
spell by sound, so these two slips are the common ones. The weighted distance charges **0.5** for
a vowel in place of a vowel and **0.5** for adding or dropping a letter next to the same letter.
Every other edit costs 1. A swap of two neighbours costs 1.

What the learner sees, keystroke by keystroke (proposed rules, real lexicon):

| Typed        | Dropdown shows                                                                |
| ------------ | ----------------------------------------------------------------------------- |
| `inter`      | prefix: international, interest, internet, …                                  |
| `interi`     | prefix: interior, interim, interior minister                                  |
| `interig`    | fuzzy: interior, interim, intriguing, interrogation, intrigue, …, interrogate |
| `interiga`   | fuzzy: **interrogation, interrogate**, intergalactic, interrogative, …        |
| `interigat`  | fuzzy: **interrogation, interrogate**, interrogative, …                       |
| `interigate` | fuzzy: **interrogate**, interrogation, interrogative, …                       |

On **Add**, `interigate` is stored as **interrogate** (distance 1; the runner-ups `interstate`
and `intricate` are at 2). With plain OSA it would be stored as typed, and the dropdown would
rank `interstate` and `intricate` above `interrogate`.

Spot checks with the proposed rule:

| Typed                    | Stored on Add | Why                                                                                                          |
| ------------------------ | ------------- | ------------------------------------------------------------------------------------------------------------ |
| `ubiquitos`              | ubiquitous    | 1 edit                                                                                                       |
| `recieve`                | receive       | swap = 1; `relieve` is also 1 but 1.1 zipf lower                                                             |
| `definately`             | definitely    | vowel = 0.5                                                                                                  |
| `recomend`               | recommend     | double letter = 0.5                                                                                          |
| `embarass`               | embarass      | wordfreq lists it at 1.84 and `embarrass` is 3.41: gap 1.57 < 2. The dropdown still shows `embarrass` first. |
| `went`, `walked`, `cats` | as typed      | real words (frequency gate) or no clear winner                                                               |

---

## §3 Proposed design

### 3.1 Data — the existing `lexicon` table, one new column

**Decided 2026-12-05: one reference table, not two.** The correction gate needs the frequency of
what the learner typed, also when it is not a dictionary headword (`walked`, `recieve`). `lexicon`
does not have those rows today. So `lexicon` gets them:

- New column `headword boolean not null default true`. The 53,538 existing rows stay `true`.
- New rows: every wordfreq single token with zipf ≥ 1.5 that is not already a key. That is
  **142,067 rows** as loaded (142,181 before Postgres merged keys that fold together) (26,143 of the 168,324 wordfreq tokens are already headwords). They have
  `headword = false`, `ru = '{}'`, `level = null`, and only `text` and `zipf` filled.
- For a headword, the existing `zipf` is already the wordfreq value, so nothing changes.
- The build adds one step to `build_lexicon.py` (wordfreq is already in `requirements.txt`), and
  `pnpm lexicon:load` loads both kinds of rows in one pass. Licence: wordfreq data is
  CC BY-SA 4.0, which `ATTRIBUTION.md` already covers.

**The cost of one table: every reader must filter on `headword`.** A non-headword row is a form or
a misspelling, never something to show or to level. The readers today:

| Reader                                                        | Without the filter                                  |
| ------------------------------------------------------------- | --------------------------------------------------- |
| `suggest_words` (latest version in 0017)                      | `walked`, `recieve` show in the dropdown            |
| `listPendingRows` in `packages/server/src/lexicon-levels.ts`  | the level job asks the LLM to level 142k extra rows |
| `scripts/level-lexicon.ts` (level counts, eval lookup)        | wrong counts                                        |
| `scripts/lexicon/load-lexicon.ts` (deletes rows not in stage) | must stage both kinds, or it deletes the new rows   |

The prefix index becomes partial (`where headword`), so the dropdown query stays the same size.
The new trigram index is partial too.

Two tables were the first proposal. They need no filter, but they hold the same kind of data
(an English token and its frequency) in two places. With 3 readers to change, one table is the
smaller design.

Plus `create extension pg_trgm` and a GIN trigram index on `lexicon.key` for single-word
headwords. The 0010 migration comment already names this as the tool for typo tolerance.

### 3.2 Server — one rule, two uses

- **RPC `similar_words(p_owner_id, p_text, p_limit)`**: trigram candidates from `lexicon`
  (`key % p_text` with similarity ≥ 0.2, top 200), with `zipf`, `level`, `ru` and the owned `word_id`. The
  RPC also returns the `lexicon.zipf` of the typed text, headword or not.
- **`packages/server/src/spelling.ts`**: a pure function that ranks the candidates by weighted distance,
  then zipf, and applies the correction rule of §2.2. The distance is the weighted one of §2.3. It is pure, so a small assert-based check
  can pin the examples above. Postgres `fuzzystrmatch.levenshtein` counts a swap as 2, so
  `recieve` would be distance 2, and it has no vowel or double-letter weights. That is why the
  distance runs in TypeScript.
- **`GET /api/v2/lexicon/suggest?q=…&fuzzy=1`**: the fuzzy fallback for the dropdown. Rows carry
  `fuzzy: true`.
- **`GET /api/v2/lexicon/correct?q=…`**: returns `{ correction: WordSuggestion | null }`.

**Where the correction runs (decided 2026-12-05: correct everywhere).**

- **`addWord`** (`POST /api/v2/lesson-items`, the collection screen) corrects on the server and
  returns `correctedFrom`. `keepSpelling: true` in the request turns it off — that is what the
  Keep button sends.
- **`addWords`** (voice tutor via `/api/v2/livekit/collection-items`, and the MCP tool) corrects
  every entry and returns `corrected: [{ from, to }]`, so the tutor can say what was saved.
  Nobody can undo a wrong fix there; the user accepted that.
- **The lesson screen** asks `/lexicon/correct` BEFORE it builds the outbox op, because the op
  carries the text. The op path itself (`lessons.ts`) does not correct, so Keep can store the
  typed text. Offline, the word is added as typed.
- **Not `resolve_words`.** Bulk lesson creation and the outbox flush stay as typed. The one-off
  sweep (§6) is the tool for anything that gets in that way.

### 3.3 Mobile — what the learner sees

**Search.** `fetchSuggestions` narrows the bucket as today. When the result is empty and the folded
input has 4+ characters, it calls the fuzzy endpoint once (debounced like today). The rows show
under a "Did you mean" label. Tapping a row fills the field, as every unowned row does today.

**Add.** When the input is one word and the learner did not pick it from the dropdown:

1. Get the fix: the collection screen gets it from its own POST, the lesson screen from
   `/lexicon/correct`. If there is no correction, or the call fails, or the device is offline,
   add the text as typed. Correction never blocks an add.
2. If there is a correction, add the **corrected** word. That is the word the database stores.
3. Show: _Added “ubiquitous” (you typed “ubiquitos”)._ with a **Keep “ubiquitos”** button.
4. **Keep** reverses it. Collection screen: if the add was `added`, `deleteWord(id)`, then add the
   original with correction off. If it was `already-present`, just add the original. Lesson
   screen: remove the item op, then an add op with the original text.

Phrases and sentences (any space in the input) are not corrected. The lexicon targets are single
words, and 44% of the lexicon is multiword idioms with their own spelling rules.

### 3.4 Phases

| Phase | What                                                                                                                                       | Ships      |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| 1     | Migration: `pg_trgm`, `lexicon.headword`, partial indexes, `similar_words`, headword filter in `suggest_words`. Loader + level job filter. | Backend    |
| 2     | `spelling.ts` + `pnpm check:spelling`, `suggest?fuzzy=1`, `lexicon/correct`, correction in `addWord` / `addWords`, shared DTOs.            | Backend    |
| 3     | Mobile: fuzzy rows in the dropdown on both screens.                                                                                        | Ask 1 done |
| 4     | Mobile: correct on Add, feedback line, Keep button on both screens.                                                                        | Ask 2 done |

Phases 1–3 are low risk. Phase 4 changes what the database stores, so it has the undo.

---

## §4 Rejected options

| Option                                   | Why not                                                                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Correct from the lexicon alone           | No inflections. Changes 55.6% of real non-lexicon words (`went → want`). §2.2                           |
| Correct silently, no undo                | 94% precision is 1 wrong fix in 17. A silent wrong fix replaces the word the learner meant.             |
| Correct inside `resolve_words`           | Would also rewrite the outbox path, where Keep must be able to store the typed text. §3.2               |
| `pg_trgm` similarity as the ranking      | 81% top-1 vs ~90% for OSA + zipf. Good for candidates only. §2.1                                        |
| `fuzzystrmatch.levenshtein` in SQL       | A swap costs 2, so `recieve`, `teh` and other swaps fall out of distance 1.                             |
| Client-only fuzzy over the 2-char bucket | Misses the 23% of slips in the first two characters, and Add on the lesson screen still needs the rule. |
| An LLM call per Add                      | Slow and paid per tap, and not deterministic. Kept as an option for phrases later (§5).                 |
| A spell-check library (hunspell, nspell) | A new dependency and a second dictionary that does not agree with the lexicon the dropdown shows.       |

---

## §5 Open questions and deferred items

- ~~**Capitalised input.**~~ **Decided 2026-12-05: no special case.** The collection does not
  store names, so capitalised input is corrected like any other word.
- **Phrases and sentences.** Out of scope. If wanted later, an LLM pass is the right tool. It could
  run in the enrichment job, which already asks the LLM about every new word.
- **Existing misspelled words.** Words already in the collection are not touched. A one-off
  `:plan` sweep could list candidates for the learner to review.
- **Two slips.** The rule fixes weighted distance ≤ 1 only. That covers two sound slips
  (`interigate`), but not two plain slips. Distance 2 adds candidates fast and lowers precision.
  The search (ask 1) still shows distance-2 rows.

---

## §6 As built (2026-12-05)

Decisions taken with the user during the build:

- **One reference table** (`lexicon.headword`), not a second table. §3.1.
- **No capital-letter exception**: the collection does not store names.
- **Correct everywhere**, voice and MCP included. §3.2.
- **One-off sweep that fixes, not only lists**: `pnpm fix:spelling:plan` / `pnpm fix:spelling`
  (`packages/server/scripts/fix-spelling.ts`). A rename clears the word's level and details so the
  jobs redo them; a fix to a word the learner already has merges the two (lesson links moved,
  popularity added, the misspelling deleted).

Applied to the live database:

| Step                                    | Result                                                                                       |
| --------------------------------------- | -------------------------------------------------------------------------------------------- |
| `pnpm db:migrate` (0022)                | `pg_trgm` installed, `headword` column, partial indexes, `similar_words`                     |
| `pnpm lexicon:load`                     | 53,538 → 195,605 rows (142,067 forms); level queue still 0                                   |
| `pnpm check:spelling --live`            | all doc examples pass; `went`, `walked`, `cats` stay as typed                                |
| `pnpm fix:spelling --skip=rogate`       | infair → unfair, ommision → omission, recrtify → rectify; interigate merged into interrogate |
| `pnpm level:items`, `pnpm enrich:words` | the 3 renamed words levelled and translated again                                            |

`rogate → rotate` was proposed by the sweep and skipped on the user's decision: `rogate` is a rare
real word, and the intended word was not clear.

What `interigate` shows in the dropdown now, from the live RPC: `interig` → interim, interior,
interrogation, …; `interiga` → **interrogation, interrogate**, …; `interigate` →
**interrogate**, interrogative, ….

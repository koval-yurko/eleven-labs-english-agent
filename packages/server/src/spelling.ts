/**
 * SERVER-ONLY typo tolerance for the add-word paths: fuzzy suggestions for the dropdown, and the
 * correction rule every write path applies. docs/2026-12-05-add-word-typo-correction.md.
 *
 * Postgres finds the candidates (`similar_words`, 0022: trigram match over single-word headwords).
 * This module ranks them and decides. It is here, not in SQL, because the distance is weighted for
 * the slips learners make by sound, and `fuzzystrmatch.levenshtein` can express neither that nor a
 * swap of two letters as one edit.
 *
 * The rule, measured in the doc's §2 (`scripts/lexicon/typo-eval.mjs` reproduces every number):
 * one-slip typos are fixed 83.6% of the time with 94.6% precision, and 2.6% of real words that the
 * lexicon does not list are changed. So a correction must always be visible and undoable where a
 * learner is watching.
 */
import { getServiceSupabase } from "./supabase/server";
import type { WordSuggestion } from "@tutor/shared/api";
import { LEXICON_LEVELS, type LexiconLevel } from "@tutor/shared/words/types";

/** A suggestion row plus the frequency the ranking needs. */
export interface SpellingCandidate extends WordSuggestion {
  zipf: number;
}

/** What `similar_words` knows about the typed text itself. */
export interface SimilarWords {
  /** `lesson_item_norm_key` of the input — the key the candidates are compared to. */
  typedKey: string;
  /** wordfreq zipf of the input from any lexicon row, headword or form; null when unknown. */
  typedZipf: number | null;
  /** The input IS a dictionary headword: never corrected. */
  typedHeadword: boolean;
  candidates: SpellingCandidate[];
}

/** The weighted distance a correction may be at. `interigate → interrogate` is exactly 1. */
const CORRECT_MAX = 1;
/** The distance a fuzzy dropdown row may be at. */
const SUGGEST_MAX = 2;
/** The fix must be this much more common (zipf) than what was typed — the real-word gate (§2.2). */
const FREQUENCY_MARGIN = 2;
/** Two fixes at the same distance must be this far apart (zipf), or there is no clear winner. */
const AMBIGUITY_MARGIN = 1;
/** What a correction may replace: one plain word. Phrases, numbers and non-Latin text pass as typed. */
const SINGLE_WORD = /^[a-z][a-z'-]*$/;

const VOWELS = new Set("aeiouy");

/**
 * Optimal string alignment distance where the slips a learner makes BY SOUND cost half:
 * a vowel for a vowel (`seperate`) costs 0.5, adding or dropping a letter next to the same letter
 * (`ocasion`, `interigate` → `interrogate`) costs 0.5. Every other edit, including a swap of two
 * neighbours (`recieve`), costs 1. Returns `cap + 1` as soon as the answer must exceed `cap`.
 */
export function weightedDistance(a: string, b: string, cap: number): number {
  if (Math.abs(a.length - b.length) > cap * 2) return cap + 1;
  let p2: number[] | null = null;
  let p: number[] = [0];
  for (let j = 1; j <= b.length; j++) {
    p.push(p[j - 1]! + (b[j - 1] === b[j - 2] || b[j - 1] === b[j] ? 0.5 : 1));
  }
  for (let i = 1; i <= a.length; i++) {
    const x = a[i - 1]!;
    const c: number[] = [p[0]! + (x === a[i - 2] || x === a[i] ? 0.5 : 1)];
    let best = c[0]!;
    for (let j = 1; j <= b.length; j++) {
      const y = b[j - 1]!;
      const sub = x === y ? 0 : VOWELS.has(x) && VOWELS.has(y) ? 0.5 : 1;
      const ins = y === b[j - 2] || y === b[j] || y === x ? 0.5 : 1;
      const del = x === a[i - 2] || x === a[i] || x === y ? 0.5 : 1;
      let v = Math.min(p[j]! + del, c[j - 1]! + ins, p[j - 1]! + sub);
      if (p2 && i > 1 && j > 1 && x === b[j - 2] && a[i - 2] === y) v = Math.min(v, p2[j - 2]! + 1);
      c.push(v);
      if (v < best) best = v;
    }
    if (best > cap) return cap + 1;
    p2 = p;
    p = c;
  }
  return p[b.length]!;
}

/**
 * Distance from a possibly half-typed input to a word: the best of the whole word and the word's
 * prefixes around the input's length. `interig` is close to `interrogate` because it is close to
 * `interr…`.
 */
function prefixDistance(typed: string, word: string, cap: number): number {
  let best = cap + 1;
  for (let d = -2; d <= 2; d++) {
    const n = typed.length + d;
    if (n < 1 || n > word.length) continue;
    best = Math.min(best, weightedDistance(typed, word.slice(0, n), cap));
  }
  return best;
}

const byZipfThenKey = (a: SpellingCandidate, b: SpellingCandidate) =>
  b.zipf - a.zipf || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/**
 * Rows for the dropdown when the exact prefix search found nothing. The input may be a whole word
 * or a half-typed one, so each candidate gets the better of the two distances; ties go to the
 * whole-word distance, then to the more common word.
 */
export function rankSuggestions(
  typedKey: string,
  candidates: SpellingCandidate[],
  limit: number,
): SpellingCandidate[] {
  return candidates
    .map((c) => {
      const whole = weightedDistance(typedKey, c.key, SUGGEST_MAX);
      return { c, whole, best: Math.min(whole, prefixDistance(typedKey, c.key, SUGGEST_MAX)) };
    })
    .filter((r) => r.best <= SUGGEST_MAX)
    .sort((a, b) => a.best - b.best || a.whole - b.whole || byZipfThenKey(a.c, b.c))
    .slice(0, limit)
    .map((r) => r.c);
}

/**
 * The correction rule (§2.2). Returns the word to store instead of what was typed, or null to
 * store it as typed. All three gates must pass:
 *
 * 1. **Is it a candidate at all?** One plain word, not a headword, and a lexicon word within
 *    weighted distance 1.
 * 2. **One clear winner.** Another word at the same distance within 1 zipf means "do not guess"
 *    (`cats` is 1 from `cast`, `cat`, `rats` and `bats`).
 * 3. **Real-word gate.** The fix must be 2 zipf more common than the input. `went` (5.5) is a word,
 *    not a slip of `want`; `recieve` (2.75) is a slip of `receive` (4.85).
 */
export function chooseCorrection(s: SimilarWords): SpellingCandidate | null {
  if (s.typedHeadword || !SINGLE_WORD.test(s.typedKey)) return null;
  const near = s.candidates
    .map((c) => ({ c, d: weightedDistance(s.typedKey, c.key, CORRECT_MAX) }))
    .filter((r) => r.d <= CORRECT_MAX)
    .sort((a, b) => a.d - b.d || byZipfThenKey(a.c, b.c));
  const best = near[0];
  if (!best) return null;
  const runnerUp = near[1];
  if (runnerUp && runnerUp.d === best.d && best.c.zipf - runnerUp.c.zipf < AMBIGUITY_MARGIN) {
    return null;
  }
  return best.c.zipf - (s.typedZipf ?? 0) >= FREQUENCY_MARGIN ? best.c : null;
}

// ── data ──────────────────────────────────────────────────────────────────────────────────────

type SimilarRow = {
  typed_key: string;
  typed_zipf: number | null;
  typed_headword: boolean;
  key: string;
  text: string;
  level: string | null;
  ru: string[] | null;
  zipf: number;
  word_id: string | null;
};

const LEVELS = new Set<string>(LEXICON_LEVELS);

/**
 * Trigram candidates for one input, with the learner's own word id on each (null owner → none).
 * Returns null when the input cannot be corrected at all: shorter than 3 characters, a phrase, or
 * nothing in the lexicon shares enough trigrams with it.
 */
export async function similarWords(
  ownerId: string | null,
  text: string,
): Promise<SimilarWords | null> {
  const { data, error } = await getServiceSupabase().rpc("similar_words", {
    p_owner_id: ownerId,
    p_text: text,
  });
  if (error) throw new Error(`similarWords: ${error.message}`);
  const rows = (data as SimilarRow[] | null) ?? [];
  const first = rows[0];
  if (!first) return null;
  return {
    typedKey: first.typed_key,
    typedZipf: first.typed_zipf,
    typedHeadword: first.typed_headword,
    candidates: rows.map((r) => ({
      key: r.key,
      text: r.text,
      // Narrowed, not cast — the same reasoning as suggestions.ts.
      level: r.level !== null && LEVELS.has(r.level) ? (r.level as LexiconLevel) : null,
      ru: r.ru ?? [],
      wordId: r.word_id,
      zipf: r.zipf,
    })),
  };
}

/** Fuzzy dropdown rows for an input the prefix search could not match. */
export async function fuzzySuggest(
  ownerId: string,
  text: string,
  limit: number,
): Promise<WordSuggestion[]> {
  const s = await similarWords(ownerId, text);
  if (!s) return [];
  return rankSuggestions(s.typedKey, s.candidates, limit).map((c) => ({
    key: c.key,
    text: c.text,
    level: c.level,
    ru: c.ru,
    wordId: c.wordId,
    fuzzy: true,
  }));
}

/**
 * The word to store instead of `text`, or null. Never throws: a correction is an improvement, and
 * an outage of it must not turn into a failed add — the word is stored as typed instead.
 */
export async function correctSpelling(
  ownerId: string | null,
  text: string,
): Promise<SpellingCandidate | null> {
  try {
    const s = await similarWords(ownerId, text);
    return s ? chooseCorrection(s) : null;
  } catch {
    return null;
  }
}

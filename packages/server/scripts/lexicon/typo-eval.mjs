// Typo-recovery measurements behind docs/2026-12-05-add-word-typo-correction.md. Offline, no DB.
//
// Usage (from the repo root):
//   uv venv /tmp/wf && uv pip install --python /tmp/wf/bin/python wordfreq
//   /tmp/wf/bin/python -I -c "from wordfreq import top_n_list as t, zipf_frequency as z; \
//     open('/tmp/wf.tsv','w').write('\n'.join(f'{w}\t{z(w,\"en\")}' for w in t('en', 10**6)))"
//   node packages/server/scripts/lexicon/typo-eval.mjs packages/server/scripts/lexicon/data/lexicon.jsonl.gz /tmp/wf.tsv
//
// Seeded RNG, so a re-run prints the same numbers. Takes a few minutes.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const [lexPath, wfPath] = process.argv.slice(2);
const lex = new Map();
for (const line of gunzipSync(readFileSync(lexPath)).toString("utf8").trim().split("\n")) {
  const r = JSON.parse(line);
  const k = r.text.toLowerCase();
  if (/^[a-z][a-z'-]*$/.test(k)) lex.set(k, Math.max(r.zipf, lex.get(k) ?? -1));
}
const wf = new Map(
  readFileSync(wfPath, "utf8")
    .split("\n")
    .map((l) => l.split("\t"))
    .map(([w, z]) => [w, Number(z)]),
);
const W = [...lex.keys()];

let seed = 42;
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const pick = (a) => a[Math.floor(rnd() * a.length)];

/** Optimal string alignment distance (Levenshtein + adjacent swap = 1), capped. */
function osa(a, b, cap) {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let p2 = null;
  let p = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const c = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (p2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, p2[j - 2] + 1);
      }
      c.push(v);
      if (v < best) best = v;
    }
    if (best > cap) return cap + 1;
    p2 = p;
    p = c;
  }
  return p[b.length];
}

const KB = ["qwertyuiop", "asdfghjkl", "zxcvbnm"];
const pos = {};
KB.forEach((row, y) => [...row].forEach((c, x) => (pos[c] = [x + y * 0.5, y])));
function near(c) {
  const p = pos[c];
  if (!p) return c;
  const n = Object.keys(pos).filter((d) => d !== c && Math.hypot(pos[d][0] - p[0], pos[d][1] - p[1]) < 1.2);
  return n.length ? pick(n) : c;
}
/** One realistic slip: drop, extra key, wrong neighbour key, swap, (un)double, wrong vowel. */
function typo(w) {
  const i = Math.floor(rnd() * w.length);
  switch (pick(["del", "ins", "sub", "swap", "dbl", "vowel"])) {
    case "del":
      return w.slice(0, i) + w.slice(i + 1);
    case "ins":
      return w.slice(0, i) + near(w[i]) + w.slice(i);
    case "sub":
      return w.slice(0, i) + near(w[i]) + w.slice(i + 1);
    case "swap":
      return i < w.length - 1 ? w.slice(0, i) + w[i + 1] + w[i] + w.slice(i + 2) : w.slice(0, -1);
    case "dbl": {
      const j = w.search(/(.)\1/);
      return j >= 0 ? w.slice(0, j) + w.slice(j + 1) : w.slice(0, i) + w[i] + w.slice(i);
    }
    default: {
      const vs = [...w].map((c, k) => ("aeiou".includes(c) ? k : -1)).filter((k) => k >= 0);
      if (!vs.length) return w.slice(0, i) + w.slice(i + 1);
      const k = pick(vs);
      return w.slice(0, k) + pick([..."aeiou"].filter((v) => v !== w[k])) + w.slice(k + 1);
    }
  }
}

const VOWELS = new Set("aeiouy");
/**
 * The proposed distance: OSA where the slips a learner makes BY SOUND cost half.
 * A vowel for a vowel (`seperate`) costs 0.5. Adding or dropping a letter next to the same letter
 * (`ocasion`, `neccessary`, `interigate` → `interrogate`) costs 0.5. Everything else costs 1.
 */
function wd(a, b, cap) {
  if (Math.abs(a.length - b.length) > cap * 2) return cap + 1;
  let p2 = null;
  let p = [0];
  for (let j = 1; j <= b.length; j++) p.push(p[j - 1] + (b[j - 1] === b[j - 2] || b[j - 1] === b[j] ? 0.5 : 1));
  for (let i = 1; i <= a.length; i++) {
    const x = a[i - 1];
    const c = [p[0] + (x === a[i - 2] || x === a[i] ? 0.5 : 1)];
    let best = c[0];
    for (let j = 1; j <= b.length; j++) {
      const y = b[j - 1];
      const sub = x === y ? 0 : VOWELS.has(x) && VOWELS.has(y) ? 0.5 : 1;
      const ins = y === b[j - 2] || y === b[j] || y === x ? 0.5 : 1;
      const del = x === a[i - 2] || x === a[i] || x === y ? 0.5 : 1;
      let v = Math.min(p[j] + del, c[j - 1] + ins, p[j - 1] + sub);
      if (p2 && i > 1 && j > 1 && x === b[j - 2] && a[i - 2] === y) v = Math.min(v, p2[j - 2] + 1);
      c.push(v);
      if (v < best) best = v;
    }
    if (best > cap) return cap + 1;
    p2 = p;
    p = c;
  }
  return p[b.length];
}

/** Lexicon words within `cap`, closest first, then most frequent. */
const ranked = (dist, q, cap) =>
  W.filter((w) => w !== q)
    .map((w) => [w, dist(q, w, cap)])
    .filter(([, d]) => d <= cap)
    .sort((a, b) => a[1] - b[1] || lex.get(b[0]) - lex.get(a[0]));

/**
 * The correction rule: the closest word within distance 1 wins only if no other word at the same
 * distance is within 1 zipf of it, and it is `margin` zipf more frequent than what was typed.
 */
function correct(dist, q, margin) {
  const c = ranked(dist, q, 1);
  if (!c.length) return null;
  const tied = c.filter(([, d]) => d === c[0][1]);
  if (tied.length > 1 && lex.get(tied[0][0]) - lex.get(tied[1][0]) < 1) return null;
  return lex.get(c[0][0]) - (wf.get(q) ?? 0) >= margin ? c[0][0] : null;
}

// Set A: whole word typed with one slip.
const pool = W.filter((w) => w.length >= 4 && lex.get(w) >= 2.5 && lex.get(w) < 6);
const typos = [];
while (typos.length < 500) {
  const w = pick(pool);
  const q = typo(w);
  if (q !== w && !lex.has(q)) typos.push([q, w]);
}
// Set B: two slips by sound, like `interigate`: a wrong vowel plus a dropped double letter.
const doubles = W.filter((w) => w.length >= 6 && lex.get(w) >= 2.5 && /(.)\1/.test(w));
const sound = [];
while (sound.length < 300) {
  const w = pick(doubles);
  const vs = [...w].map((c, k) => ("aeiou".includes(c) ? k : -1)).filter((k) => k >= 0);
  const k = pick(vs);
  let q = w.slice(0, k) + pick([..."aeiou"].filter((v) => v !== w[k])) + w.slice(k + 1);
  const j = q.search(/(.)\1/);
  if (j < 0) continue;
  q = q.slice(0, j) + q.slice(j + 1);
  if (!lex.has(q)) sound.push([q, w]);
}
// Set R: real words the lexicon does not have (inflections, names, new words). Must stay as typed.
const realPool = [...wf]
  .filter(([w, z]) => z >= 2.5 && z < 5.5 && w.length >= 4 && /^[a-z]+$/.test(w) && !lex.has(w))
  .map(([w]) => w);
const reals = Array.from({ length: 500 }, () => pick(realPool));

const pct = (x, n) => `${((100 * x) / n).toFixed(1)}%`;
for (const [name, dist, margin] of [
  ["OSA, margin 2.5", osa, 2.5],
  ["weighted, margin 2.5", wd, 2.5],
  ["weighted, margin 2", wd, 2],
  ["weighted, margin 1.5", wd, 1.5],
]) {
  const cells = [];
  for (const set of [typos, sound]) {
    let fired = 0;
    let right = 0;
    let top8 = 0;
    for (const [q, w] of set) {
      const c = correct(dist, q, margin);
      if (c) fired++;
      if (c === w) right++;
      if (ranked(dist, q, 2).slice(0, 8).some(([x]) => x === w)) top8++;
    }
    cells.push(`search top8 ${pct(top8, set.length)} fixed ${pct(right, set.length)} precision ${pct(right, fired)}`);
  }
  const wrong = reals.filter((q) => correct(dist, q, margin));
  console.log(`${name}\n  1 slip:      ${cells[0]}\n  sound slips: ${cells[1]}`);
  console.log(`  real words changed ${pct(wrong.length, reals.length)} e.g. ${wrong.slice(0, 5).map((q) => `${q}→${correct(dist, q, margin)}`).join(" ")}`);
}
for (const q of ["interigate", "ubiquitos", "recieve", "definately", "recomend", "embarass", "went", "walked", "cats"]) {
  const top = ranked(wd, q, 2).slice(0, 3).map(([w, d]) => `${w}(${d})`).join(", ");
  console.log(`${q.padEnd(11)} search: ${top.padEnd(42)} Add stores: ${correct(wd, q, 2) ?? q}`);
}

// 3. Half-typed word with one slip, where the exact prefix search finds nothing.
const longPool = W.filter((w) => w.length >= 7 && lex.get(w) >= 2.5 && lex.get(w) < 5);
const pd = (q, w) => Math.min(...[-1, 0, 1].map((d) => osa(q, w.slice(0, q.length + d), 1)));
let n = 0;
let p1 = 0;
let p8 = 0;
let head = 0;
for (let k = 0; k < 300; k++) {
  const w = pick(longPool);
  const p = w.slice(0, Math.max(4, Math.round(w.length * (0.5 + rnd() * 0.3))));
  const i = 1 + Math.floor(rnd() * (p.length - 1));
  const q = rnd() < 0.5 ? p.slice(0, i) + p.slice(i + 1) : p.slice(0, i) + pick([..."aeiou"]) + p.slice(i + 1);
  if (q === p || W.some((x) => x.startsWith(q))) continue;
  n++;
  if (q.slice(0, 2) === w.slice(0, 2)) head++;
  const at = W.filter((x) => pd(q, x) <= 1)
    .sort((a, b) => lex.get(b) - lex.get(a))
    .indexOf(w);
  if (at === 0) p1++;
  if (at >= 0 && at < 8) p8++;
}
console.log(
  `half word, 1 slip, prefix search empty (n=${n}): top1 ${((100 * p1) / n).toFixed(1)}%` +
    ` top8 ${((100 * p8) / n).toFixed(1)}% | first 2 chars intact ${((100 * head) / n).toFixed(1)}%`,
);

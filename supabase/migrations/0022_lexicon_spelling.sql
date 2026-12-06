-- 0022_lexicon_spelling.sql — typo-tolerant search and spelling correction for add-word.
--
-- See docs/2026-12-05-add-word-typo-correction.md. Four changes:
--
--   1. `lexicon.headword`. The table stays the ONE English reference table, and now also holds the
--      word forms wordfreq knows (`walked`, `went`, and common misspellings such as `recieve`) as
--      headword = false rows. They exist only to answer "how common is what the learner typed?",
--      the corrector's real-word gate (§2.2). They have no translation and no level, and every
--      reader that shows or levels rows must filter `where headword`.
--   2. Partial indexes: the prefix index covers headwords only, so the dropdown query keeps its size.
--   3. `pg_trgm` and a trigram index for the typo-tolerant candidate search (0010 named it as the
--      tool for this, and deferred it).
--   4. `suggest_words` filters on headword; the new `similar_words` returns trigram candidates.
--
-- The ranking (weighted edit distance) and the correction rule are NOT here: they live in
-- packages/server/src/spelling.ts, which ranks the candidates this function returns.

create extension if not exists pg_trgm with schema extensions;

-- ---------------------------------------------------------------------------------------------
-- 1. The headword flag
-- ---------------------------------------------------------------------------------------------
-- Default true: the 53,538 rows already here are all dictionary headwords. `pnpm lexicon:load`
-- then adds the forms from data/forms.tsv.gz with headword = false.
alter table lexicon add column headword boolean not null default true;

comment on column lexicon.headword is
  'True for a dictionary entry (shown in suggestions, levelled). False for a word form from '
  'wordfreq kept only for its zipf (spelling correction gate). Readers that show or level rows '
  'must filter on it.';

-- ---------------------------------------------------------------------------------------------
-- 2 + 3. Indexes
-- ---------------------------------------------------------------------------------------------
drop index lexicon_prefix_idx;
create index lexicon_prefix_idx on lexicon (key text_pattern_ops) where headword;

-- Single-word headwords only: corrections and fuzzy suggestions target a word, and 44% of the
-- headwords are phrases that would only add noise to a trigram match.
create index lexicon_trgm_idx on lexicon using gin (key extensions.gin_trgm_ops)
  where headword and key not like '% %';

-- ---------------------------------------------------------------------------------------------
-- 4a. suggest_words — 0017's body with `and l.headword`
-- ---------------------------------------------------------------------------------------------
-- ⚠️ The ORDER BY is still byte-for-byte 0013's: the client narrows a cached bucket by re-applying
-- it. Same signature and return type, so `create or replace` is enough this time.
create or replace function suggest_words(p_owner_id text, p_prefix text, p_limit int default 8)
returns table (key text, text text, level text, ru text[], word_id uuid)
language plpgsql
stable
as $fn$
declare
  k   text := lesson_item_norm_key(p_prefix);
  pat text;
begin
  if k is null or length(k) < 2 then return; end if;

  pat := replace(replace(replace(k, '\', '\\'), '%', '\%'), '_', '\_') || '%';

  return query
    select l.key, l.text, l.level::text, l.ru, w.id
      from lexicon l
      left join words w on w.owner_id = p_owner_id and w.norm_key = l.key
     where l.key like pat escape '\'
       and l.headword
     order by (l.key like '% %'), l.zipf desc, l.key
     limit least(greatest(coalesce(p_limit, 8), 1), 2000);
end $fn$;

-- ---------------------------------------------------------------------------------------------
-- 4b. similar_words — trigram candidates for a possibly misspelled single word
-- ---------------------------------------------------------------------------------------------
-- Returns up to p_limit single-word headwords that share trigrams with the input, plus, on every
-- row, the input's own key and its zipf (from any lexicon row, headword or not; NULL when wordfreq
-- does not know it). Measured offline: with similarity ≥ 0.2, the intended word is in the top 200
-- for 99.7% of one-slip typos and 80.5% of half-typed words with a slip (doc §3.2).
--
-- `set pg_trgm.similarity_threshold` on the function scopes the 0.2 to this call; the `%`
-- operator is what lets the GIN index answer it.
create function similar_words(p_owner_id text, p_text text, p_limit int default 200)
returns table (
  typed_key      text,
  typed_zipf     real,
  typed_headword boolean,
  key            text,
  text           text,
  level          text,
  ru             text[],
  zipf           real,
  word_id        uuid
)
language plpgsql
stable
set search_path = public, extensions
set pg_trgm.similarity_threshold = 0.2
as $fn$
declare
  k  text := lesson_item_norm_key(p_text);
  tz real;
  th boolean;
begin
  if k is null or length(k) < 3 or k like '% %' then return; end if;

  select l.zipf, l.headword into tz, th from lexicon l where l.key = k;

  return query
    select k, tz, coalesce(th, false), l.key, l.text, l.level::text, l.ru, l.zipf, w.id
      from lexicon l
      left join words w on w.owner_id = p_owner_id and w.norm_key = l.key
     where l.headword
       and l.key not like '% %'
       and l.key % k
       and l.key <> k
     order by similarity(l.key, k) desc, l.zipf desc, l.key
     limit least(greatest(coalesce(p_limit, 200), 1), 500);
end $fn$;

revoke all on function similar_words(text, text, int) from public;
grant execute on function similar_words(text, text, int) to service_role;

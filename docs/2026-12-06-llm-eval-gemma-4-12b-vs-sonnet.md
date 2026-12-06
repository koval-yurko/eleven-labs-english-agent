# LLM eval: Gemma 4 12B against Claude Sonnet on real lessons

Date: 2026-12-06. Status: 1 custom model (Gemma 4 12B), a control run (Sonnet 5.5) and Haiku 5.5, both through the OCP proxy.

The question: can our own LLM endpoint (LLM-A Gemma 4 12B) teach a voice lesson as well as Claude Sonnet,
and does it answer fast enough for voice? The eval design is in `docs/2026-12-04-llm-eval-design-v2.md`.
The judge runs through the OCP proxy (`docs/2026-12-04-llm-eval-design-v2.md` §15).

## 1. What ran

| Item | Value |
|---|---|
| Dataset | LangSmith `tutor-lesson-turns`: 37 LLM requests from 11 real LiveKit lessons (155 turns read; the rest failed the reference rules). Splits: lesson-start 6, learner 14, continue 17. Prompt versions words-4.0 to words-4.5. |
| Reference | What Claude Sonnet answered in the real lesson (`claude-sonnet-5-5` 33, `claude-sonnet-5` 4). |
| Candidate | `custom-gemma-4-12b` (LLM-A Gemma 4 12B, our gateway on Modal), through `createLlmFor` in `@tutor/llm`: the same adapter, tools and tool-first `lesson_complete` that a lesson uses. |
| Control | `ocp:claude-sonnet-5-5`: Claude Sonnet 5.5, the tutor model of the real lessons, asked again through the OCP proxy (an eval-only candidate). Quality only: the proxy sends the whole reply at the end and reports no tokens. |
| Candidate | `ocp:claude-haiku-5-5`: Claude Haiku 5.5 through the OCP proxy; quality only, like the control. |
| Judge | `claude-opus-5-5` through the OCP proxy. It scores each reply 1-5 against the Sonnet reference: role, english, level, voice and overall (5 = as good as Sonnet or better, 3 = usable but clearly worse, 2 = poor). |
| Command | `pnpm eval tutor-turns --models custom-gemma-4-12b` (and `--models ocp:claude-sonnet-5-5`, `--models ocp:claude-haiku-5-5`), then `pnpm --filter @tutor/eval-tutor-turns analyze`. |
| Experiments | `custom-gemma-4-12b-b4e8e451`, `ocp-claude-sonnet-5-5-faf5db33` and `ocp-claude-haiku-5-5-c74e7dcb` in LangSmith (dataset → Experiments). |

## 2. Results

### Quality (judge, 1-5, Sonnet = 5)

| Model | Overall | Role | English | Level | Voice | Tool-call accuracy | Judged |
|---|---|---|---|---|---|---|---|
| Claude Sonnet (reference) | 5 by definition | – | – | – | – | – | – |
| Sonnet 5.5 again (control) | **4.68** | 4.62 | 4.73 | 4.84 | 4.30 | 100% (37/37) | 37/37 |
| Haiku 5.5 | **3.92** | 4.00 | 4.28 | 4.51 | 3.97 | 100% (37/37) | 37/37 |
| Gemma 4 12B | **2.51** | 2.65 | 3.65 | 3.57 | 2.89 | 97% (36/37) | 37/37 |

Gemma's overall scores: 0 turns at 5, 7 at 4, 7 at 3, 21 at 2 and 2 at 1. So 7 of 37 turns (19%) are
close to Sonnet, and 23 of 37 (62%) are poor or wrong.

The control run's overall scores: 28 turns at 5, 6 at 4 and 3 at 3; none below 3. The same model asked again does
not get 5 every time, because a second reply differs from the first. So the top of the scale in practice is about
4.7, not 5: read Gemma's 2.51 against 4.68. The control's 3 lowest turns are learner turns where it asked the
learner to repeat a word that the reference understood, or did not slow down when asked.

Haiku 5.5's overall scores: 15 turns at 5, 8 at 4, 10 at 3 and 4 at 2; none at 1. It is close to Sonnet when the
lesson simply goes on (continue 4.65) and weaker when the learner speaks (learner 3.15). Its 4 turns at 2 are all
learner turns: it ignored a request to slow down, said a word was "already saved" with no tool call, taught a vowel
wrong ("ruling" with the vowel of "bull"), and kept teaching an item the learner had called clear. It also packs
several items into one turn, as Gemma does, but less often.

| Split | Runs | Gemma overall | Gemma role | Gemma english | Gemma voice | Haiku 5.5 overall | Control overall |
|---|---|---|---|---|---|---|---|
| lesson-start | 6 | 2.17 | 2.33 | 3.50 | 3.33 | 3.50 | 4.67 |
| learner | 14 | 2.29 | 2.64 | 3.79 | 2.79 | 3.15 | 4.29 |
| continue | 17 | 2.82 | 2.76 | 3.59 | 2.82 | 4.65 | 5.00 |

### Performance

| Model | TTFT p50 / p95 | Total time p50 / p95 | Errors | 429s | Cold start |
|---|---|---|---|---|---|
| Claude Sonnet (from the lesson ledger, 35 turns) | 1428 / 2146 ms | – | – | – | none |
| Gemma 4 12B (warm) | 1145 / 4383 ms | 14.6 / 66.3 s | 0 | 0 | 328 s |

- Sonnet's numbers come from the real lessons (`livekit_turn_ledger.llmTtftMs`, LiveKit Cloud worker, Anthropic
  API with prompt caching). Gemma's numbers come from this Mac through our gateway. The 2 rows are not under the same
  conditions; read them as a rough comparison.
- The run counts errors and 429s only for the candidate. The dataset keeps only clean Sonnet turns, so it has no
  Sonnet error rate.
- Reply length is similar: 2214 characters for Gemma and 2250 for Sonnet, on average.
- Total time is long because a chunked lesson asks for a long reply. Speech is slower than the text stream, so the
  total time is not a problem for voice. The TTFT is what the learner hears as a pause.
- The proxy runs (Sonnet 5.5 and Haiku 5.5) have no valid speed numbers: the proxy sends the whole reply at the
  end (TTFT p50 6.6 s = total time) and reports 0 tokens. Use the ledger row for Sonnet's speed.
- Cold start: Gemma scales to 0. The first wake-up took 328 s (5.5 min) before `/health` answered 200.
  The worker shows the wake-up progress, but a learner still waits.

## 3. Example turns

Short parts of 3 turns, with the judge's note. The full turns are in `.local/eval/tutor-lesson-turns/analysis-2026-12-06.md` (gitignored).

**1. Wrong pronunciation taught as correct (continue, overall 2).**
- Sonnet: "Intervene: the stress falls on the last syllable, in-ter-VENE. … IN-ter-vene, no; in-ter-VENE, yes."
- Gemma: "The stress is right at the start on the first syllable: IN-ter-vene. A common mistake is to put the stress on the end, like 'inter-VEEN' …"
- Judge: Gemma teaches the stress backwards and calls the correct form a mistake. The same run has more errors of
  this type: "de-PLE-ted" with a "voiced t", an open "ah" in abandon, and "dis-POSE" without the /z/.

**2. Microphone noise (learner, overall 1).**
- Learner: "The. Oh."
- Sonnet: goes on with the word abandon, as the prompt asks for noise.
- Gemma: "I'm sorry about that, that came through a bit broken—once more?"
- Judge: Gemma stops the lesson and asks for a repeat. The prompt says to ignore noise and continue.

**3. A save request (learner, overall 2).**
- Learner: "… I want you add this word to our collection."
- Sonnet: re-teaches abandon, with no tool call.
- Gemma: calls `add_words_to_collection` with no text.
- Judge: Gemma said nothing, so it scored low. But the learner asked to save the word, so the tool call is
  correct, and Sonnet's reference missed it. This is the one tool-call mismatch (36/37). In a lesson, the worker
  asks the model again after the tool, so the learner hears a second reply. The eval measures only the first
  request, so the low score is partly an artifact of the eval.

Other patterns in the judge notes: Gemma often puts 2 lesson items in one "continue" chunk, and stops in the
middle of a sentence. It skips the Russian for word forms, and its recap does not ask the learner with cues.

## 4. Recommendation

**Keep Claude Sonnet as the tutor model. Do not use Gemma 4 12B for real lessons yet.**

1. Quality is the blocker. The mean is 2.51 of 5, against 4.68 for Sonnet 5.5 asked again. No turn is as good as
   Sonnet, and 62% are poor or wrong.
   The worst problem is wrong pronunciation advice: a learner cannot see that it is wrong, and it is the
   opposite of what a tutor is for.
2. Speed is good enough once the model is warm. The TTFT p50 is 1.1 s, which is less than Sonnet's 1.4 s. The p95 is
   4.4 s, which a learner hears as a long pause.
3. The cold start of 5.5 min makes Gemma usable only after a wake-up, or with a minimum of 1 warm instance.
   Haiku 5.5 (3.92) is between Gemma and Sonnet. It is good enough for "continue" turns, but not for learner turns,
   where it ignores requests and once taught a sound wrong. Its speed on the Anthropic API was not measured here;
   to judge it as a cheaper tutor model, run a real lesson on a Haiku prompt version and read the ledger TTFT.
4. Next steps, if a custom model stays a goal:
   - run the same eval on a larger model (`custom-qwen3-32b`, once it has an endpoint): one command, no code change;
   - write a Gemma prompt version that cuts the reply into smaller chunks and leaves out the pronunciation
     part. The pronunciation part is where Gemma is most often wrong;
   - make the worker write one ledger record per LLM request, to get more clean examples and tool-call references.

## 5. What the numbers cannot show

- 37 examples from 11 lessons and 1 learner. A difference of less than about 0.3 in a mean is not meaningful.
- 0 references have a tool call. The 97% tool-call accuracy means "did not call a tool when Sonnet did not". The
  tool-first `lesson_complete` and the follow-up reply after a tool are not tested.
- 1 sample per turn, and 1 judge (Opus 5.5) with no human check of its scores.
- The dataset prompts are words-4.0 to words-4.5, which were written for Claude. Gemma's own version, words-4.6,
  uses the chunked prompt of words-4.2, and 19 of the 37 examples come from words-4.2 lessons. So about half of the
  examples use the exact prompt that a Gemma lesson uses.
- The reference is Sonnet's real reply, not an ideal reply. Example 3 shows that Sonnet can also be wrong.

## 6. How to run it again

```bash
pnpm eval:plan tutor-turns --models custom-gemma-4-12b   # no LLM call
pnpm eval tutor-turns --models custom-gemma-4-12b         # about 12 min, plus the cold start (up to 5.5 min)
pnpm eval tutor-turns --models ocp:claude-haiku-5-5       # same cost as the control
pnpm eval tutor-turns --models ocp:claude-sonnet-5-5      # control: 74 proxy requests (37 + 37 judge) of the key's 100 a day
pnpm --filter @tutor/eval-tutor-turns analyze             # writes .local/eval/tutor-lesson-turns/analysis-<date>.md
```

Keys: `GEMMA_API_KEY` in `services/voice-worker/.env`; `CLAUDE_OCP_URL` and `CLAUDE_OCP_KEY` in `packages/eval/.env`;
`LANGSMITH_API_KEY` in `services/api/.env`.

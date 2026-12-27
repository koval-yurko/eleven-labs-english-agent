# One learner question became 3 turns: cause and fix options (words-4.8)

Date: 2026-12-26. Status: research, no code changes. Card: "Prompt v4.8 flow".

Session: `RM_rAdRjVcBMwaG` (job `AJ_YYCTocHQWXdZ`, Mac worker `tutor-local`, 2026-12-25 23:48–23:49 UTC).
Stack in this session: words-4.8. STT `local-mac-stt-b` is STT-B Whisper large-v3 turbo, streaming
over `/v1/listen` on the Mac. TTS `local-mac-tts-b` is TTS-B Qwen3-TTS on the same Mac. The LLM is
Claude Sonnet. The turn plan is `patient` (endpointing `minDelay` 800 ms, `maxDelay` 4000 ms at the time; 2500 ms since §5.3).
`turnHandlingFor` sets interruption `minWords` to 0, because the profile has `finalLagMs` 2100.

## 1. What the learner did and what the tutor did

All times are 23:49:xx UTC. The sources are the LiveKit traces, the worker's `[timeline]` log lines
and the SDK log.

| Time | Event |
|---|---|
| 02.76–03.26 | The learner says "Would you". The local VAD reports user speaking. |
| 03.95–07.12 | The learner says "please repeat one more time all words we have". |
| 08.13 | STT final 1 arrives: "Would you" (5.4 s after speech start). |
| 10.86 | Turn 1 is committed. The tutor answers the fragment: "Dispose of, with the little word 'of'…" (plays 13.3–18.8). |
| 18.85 | STT final 2 arrives: "Please repeat one more time all words we have." This is **11.7 s after the learner stopped**. Turn 2 is committed at once and interrupts reply 1. |
| 20.9–24.1 | The tutor answers: "Of course. Our five words today are dispose," |
| 24.15 | STT final 3 arrives: "We'll be right back." The learner did not say this. Whisper hallucinated it, from audio that has no learner speech. Turn 3 is committed and interrupts reply 2. |
| 27.9–38.3 | The tutor gives the answer a second time: "Of course, here are all five again…". |

The learner asked 1 question. The tutor heard 3, and answered each one in order.
The real answer started 13.8 s after the learner stopped. Then the tutor cut it off and played it again.

## 2. Why: how `@livekit/agents` 1.9.1 builds a turn

The SDK source is `services/voice-worker/node_modules/@livekit/agents/dist/voice/audio_recognition.js`.

1. Each `FINAL_TRANSCRIPT` is appended to one buffer, `audioTranscript` (`processSTTEvent`).
2. Our STT-B plugin sends `END_OF_SPEECH` after every final (`resultEvents` in `listen-stt.ts`).
   Each `END_OF_SPEECH` or final starts the end-of-turn task (`runEOUDetection`).
3. The task waits `minDelay`, counted from `lastSpeakingTime`. It waits `maxDelay` when the turn
   detector says the text is not finished. **Then it commits the whole buffer as one user turn
   and clears the buffer.**
4. `lastSpeakingTime` comes from the final's audio end time. A final that arrives late is already
   older than `minDelay`. So the wait is 0, and the SDK commits the final alone, immediately.
5. A final that arrives after a commit starts a new buffer, so it becomes a new turn. The SDK warns
   about this once per session. It did so at 18.848: "transcript arrives after turn has been
   committed. consider raising `minDelay`…".
6. In `agent_activity.js`, each committed turn interrupts the reply that is playing
   (`userTurnCompletedImpl`). Then it writes the user message and starts a new reply.

The rule is: **finals merge into one turn only when they arrive before the commit.** With this STT,
a final arrives 2.1 s after the speech ends in the best case, and 5–12 s in this session. The commit
comes 0.8 s after the speech ends. So each STT segment becomes its own turn. When the STT server cuts
one utterance into 2 segments, the tutor gets 2 turns.

I checked 2 other places where the delay could come from:

- **The SDK does not hold the finals.** The SDK can hold transcripts while the agent speaks (the
  "transcript gate"). This needs adaptive interruption, and the log says "adaptive interruption is
  disabled by default in production mode". So the gate is off.
- **Our plugin does not hold the finals.** `ListenSpeechStream.run` puts each `Results` message on
  the queue as it arrives.

So the delay comes from the STT-B server, before our code. Two causes are likely. The worker does
not log STT arrival times yet, so I cannot yet tell which one it is (§5, step 1).

- **A. The server's VAD did not close the segment.** STT-B ends a segment on its own pause detection,
  or after 12 s of speech. Final 2 arrived about 15 s after the segment started (03.95). That fits a
  segment that stayed open until the 12 s limit, plus the decode time. Something kept the server's
  VAD "in speech": room noise, or the tutor's voice from the phone speaker. Final 3 is then the next
  chunk of that sound, and Whisper turned the non-speech into "We'll be right back.".
- **B. GPU contention on the Mac.** STT-B and TTS-B run on the same Mac. Final 2 and final 3 each
  arrived while TTS-B synthesized a reply (11.8–18.9 and 20.1–24.2). Final 1 arrived 5.1 s after the
  end of its segment, while TTS was idle. That is already 2.4 times the measured 2.1 s.

A and B can both be true. Each one alone causes the split. Each one also makes the tutor late.

## 3. What "logically consistent" needs

The user's requirement: one thing the learner says is one turn. The tutor answers it once, even
when STT, TTS and the LLM are slow. This needs 3 properties:

1. **One utterance, one turn.** The worker, not the STT server, decides where an utterance ends. The
   worker commits the turn only when it has the text for all the speech it heard.
2. **No answer to text that has no speech.** A final whose audio window has no learner speech (by
   the local VAD) is dropped.
3. **Late text joins the turn it belongs to.** It does not start a new turn after the tutor has
   started to answer.

## 4. Fix options

| # | Option | Fixes | Latency cost | Effort | Risk |
|---|---|---|---|---|---|
| 1 | **Measure first**: log each STT `Results` (arrival time, `is_final`, audio start and end, lag). No text in the log. | Shows whether cause A or B, per session | none | XS: 1 log line in `listen-stt.ts` | none |
| 2 | **Finalize at local end of speech**: when the local VAD reports that the user stopped, and stays silent for a short time (for example 600 ms), send `Finalize` to STT-B. Cancel it if the learner speaks again. | Cause A: the server closes the segment when the learner stops, not 12 s later. Fewer segments per utterance. | Less latency: final ≈ decode time after the pause | S: the plugin already turns a flush into `Finalize`. The worker needs a way to reach the open stream, because the Node SDK never flushes (project memory 63896764). | A too-short silence still cuts a thinking pause. Tune the silence on the replay corpus. |
| 3 | **Completeness gate before the reply**: in `TutorAgent.onUserTurnCompleted`, if the STT still has speech without a final, wait for that final, up to a cap (for example 3 s). Append its text to the same user message. When the extra final then arrives as its own turn, drop it there with `StopResponse`. | Property 1 and 3, also when the STT is slow for any reason | Waits only while a segment is open. In this session: one answer at about 18.9 instead of 3 answers. | M: state shared by the plugin and the agent, plus check cases | The cap decides what happens when the STT is very slow. Then the tutor answers the part it has. |
| 4 | **Drop finals with no speech**: compare the final's audio window with the local VAD's speech intervals. Drop the final when they do not overlap. Optionally, also use a short list of known Whisper hallucinations ("We'll be right back.", "Thanks for watching."). | Property 2 (final 3 in this session) | none | S | A learner whisper that the VAD missed is lost. The list alone is fragile, so use it only as a second check. |
| 5 | **Raise `minDelay`** above the STT lag (for example 2500 ms) for slow-STT profiles | Merges finals that arrive within the delay | **+1.7 s on every turn** | XS | Does not help with a 12 s late final. Every answer is late. Not recommended as the fix. |
| 6 | **Separate the STT from the TTS GPU**: use the gateway Whisper (`custom-whisper-large-v3-turbo`, already a learner option in 4.8), a smaller STT model on the Mac, or a priority for STT on the Mac | Cause B | Lower STT lag under load | S–M, outside this repo for the Mac side | The gateway has a cold start (project memory d2312ba1) |
| 7 | **Turn off preemptive generation** for slow-STT profiles (`turnHandling.preemptiveGeneration`) | Removes wasted LLM calls, such as the discarded greeting at 08.13 | none | XS | Small. Preemptive generation is useless here, because the commit already comes after the final. |

A related problem, not the split itself: each new reply's LLM call starts 50–80 ms before the cut-off
reply is written to the chat history (idea `1180d3f7`). Options 2–4 make this rare, because they
remove the back-to-back interruptions. It still needs its own fix later.

## 5. Recommendation and order

1. **Option 1 (measure).** It is one log line, and it tells which cause to fix first.
2. **Option 4 (drop finals with no speech).** It is small, and it removes the worst symptom: the
   tutor repeats an answer to a phrase the learner never said.
3. **Option 3 (completeness gate).** This is the fix that gives "one question, one turn" no matter
   how slow the STT is. Build it as a pure function plus thin wiring, so that `check.ts` can test it.
4. **Option 2 (Finalize at local end of speech).** It makes the gate wait less, and it reduces cause A.
   Tune the silence after measurements.
5. **Option 6** if the step 1 logs show cause B. **Option 7** at any time, as a one-line change.

Do not use option 5 as the fix. It makes every turn slower, and it does not fix a late final.

### 5.1 Status (2026-12-27): steps 1–3 built, branch `kanban/stt-b-turn-guard`

- `services/voice-worker/src/turn-guard.ts`: `hadSpeech`, `isCovered`, `uncoveredSpeech` and
  `TurnGuard`. The values are slack 600 ms and cap 4 s after the speech ends. There is also a safety
  limit of 15 s, for a VAD that never reports the end of speech.
- `listen-stt.ts`: `audioWindow`. It logs `[stt-b …] final Nch audio a–bs lag Xs` and the first
  partial of a segment, with no text. It asks the guard about each final, and it sends neither a
  dropped final nor an absorbed final to the SDK.
- `agent.ts`: the guard is used only for STT-B profiles (`ListenSTT`). The VAD feeds it through
  `UserStateChanged`. `TutorAgent.onUserTurnCompleted` waits on it and merges the text.
- Review fixes: the wall clock gets a new point after each gap in the audio frames. A muted mic
  sends no frames, so a single anchor put every final after a mute into the wrong time, and the
  guard dropped it. A span counts as covered when a final ends within 1.2 s of the VAD's end,
  because the VAD reports the end after its silence window. With no VAD span at all, the guard
  forwards every final (fail open).
- Checks: `pnpm --filter voice-worker check` passes 334 properties. With the guard turned off,
  10 of the first 331 fail. `pnpm typecheck` and `pnpm lint` pass.
- Not tested yet: a real lesson. After a CI deploy, read the new `[stt-b]` lag lines. They tell
  cause A from cause B (§2).
- Known limit: in RM_rAdRjVcBMwaG, final 2 came 11.7 s late. That is more than the 4 s cap, so it
  would still become a new turn. Steps 4 and 5 are for delays of that size.
- Also open: the session gave no audio window for "We'll be right back.". If its window starts within
  600 ms of the learner's speech, the guard does not drop it.

### 5.2 First lesson on the guard, and step 4 (2026-12-27)

Session `RM_Doyx5EVVp2Xu` (09:32 UTC) was the first lesson with the guard:

- The question "Ok. Let's move to robustness immediately." came as one final and was one turn.
- STT-B then sent 2 more finals for the end of that speech: "Inmediatamente." (lag 18.3 s) and a
  9-character final (lag 23.4 s). Their reported windows were 0.34 s and 0.12 s, inside the
  learner's speech, so the guard let them through. Each one interrupted the answer.
- The partials were only 0.6–1.1 s behind real time, so the server keeps up (not cause B). The
  server's segments were the problem (cause A): segment 1 opened about 5 s before the learner spoke,
  and segment 2 stayed open for about 18 s.

Step 4, built on branch `kanban/stt-b-finalize`:

- `ListenSTT.userSpeech(speaking)` gets the session VAD's events from `agent.ts`. On a stop, it waits
  `FINALIZE_AFTER_SILENCE_MS` (200 ms; the VAD has already waited about 550 ms of silence) and then
  calls `finalize()`, which flushes every open stream. The plugin sends a flush as `Finalize`. New
  speech cancels the timer.
- Each `Finalize` is logged as `[stt-b …] Finalize at Xs`. The final that answers it is logged as
  `final (Finalize)`.
- The STT-B server's own test measured a final 1.05 s after `Finalize` (its README, gate 8).
- Checks: `pnpm --filter voice-worker check` passes 340 properties. With the timer turned off, 2 of
  them fail. `pnpm typecheck` and `pnpm lint` pass.
- Not tested yet: a real lesson. Expected: finals about 1 s after the learner stops, and no late
  tail finals.

### 5.3 Step 4 in a real lesson, and a shorter maxDelay (2026-12-27)

Session `RM_Sd9LDK77XLzT` (13:00 UTC) was the first lesson with `Finalize`:

- Every final answered a `Finalize`. The lag was 0.52–1.44 s after the audio ended (usually about
  0.6 s), down from 6.7–23 s. There were no late tail finals.
- The turn guard joined the parts of one utterance 5 times (waits of 0.2–0.8 s). New turns came only
  when the learner spoke over the tutor.
- The time from the learner's stop to the tutor's voice was usually 2.3–3.0 s (it was 9–14 s).

Three turns still waited the full 4 s. The turn detector is LiveKit's audio model
`turn-detector-v1` (language `ru`, unlikely threshold 0.36):

| Case | End-of-turn probability | Wait |
|---|---|---|
| 3 slow turns | 0.30, 0.11, 0.16 | `maxDelay` 4.0 s |
| Normal turns | 0.60–0.78 | `minDelay` 0.8 s |
| 6 real thinking pauses (the learner went on) | 0.05–0.27 | the learner spoke again 0.3–1.35 s after the VAD's end |

Thinking pauses and finished mixed-language turns get the same low scores, so a threshold cannot
separate them. The fix is a shorter low-score wait: patient `maxDelay` 4000 → 2500 ms (normal
2000 ms, eager 1500 ms, to keep the plan ladder). Every LiveKit lesson uses patient. The longest
thinking pause ended about 1.9 s after the speech, so 2.5 s keeps about 0.6 s of margin. To measure
it, count `eot≈2500ms` in the `[ledger]` lines, and `user_resumed` waits longer than 2.5 s.

Not changed: a lower Russian threshold (it would cut 2 of the 6 thinking pauses), forcing English,
editing the transcript text (the detector works on audio), and STT turn mode. Separate problems seen
in the same lesson: one TTS first byte took 4.1 s, and Whisper wrote "Продолжение следует..." on
pauses and heard "add a word" as "award".

## 6. How to test locally, without the production Mac worker

The Mac worker `tutor-local` is production, and it deploys only through CI. Do not run or restart
it by hand.

- **Offline checks (`pnpm --filter voice-worker check`).** Write the gate (option 3) and the
  no-speech filter (option 4) as pure functions. Their input is a list of events: VAD speech
  intervals, and STT finals with an arrival time and an audio window. Their output is the turns and
  the dropped finals. Cases:
  - This session's sequence gives 1 turn with the full question, and drops "We'll be right back.".
  - 2 real questions with a long pause between them give 2 turns.
  - A final that never arrives: the gate commits what it has when the cap runs out.
  - A thinking pause inside one sentence gives 1 turn.
- **Local voice test with `lk agent console`.** Run it in voice mode on the current branch, with the
  dispatch fixture `pnpm --filter @tutor/server dispatch:fixture words-4.8 > services/voice-worker/.local/dispatch.json`.
  This does not register a worker on LiveKit Cloud. Say a question with a pause in the middle
  ("Would you… please repeat the words"), then compare the `[timeline]` and STT timing lines.
  Warning: this uses the same Mac STT and TTS model servers. To test cause B, choose the gateway
  Whisper in the fixture and compare the STT lag.
- **Do not use `pnpm --filter voice-worker dev` for this.** It registers on the shared LiveKit
  project and can take real lessons.
- **After a CI deploy**, run one real lesson with the same question. Then read its traces: there
  must be 1 `user_turn` for the question and 1 reply.

## 7. Evidence kept

No audio, transcript dumps or smoke scripts are kept in the repository. The numbers above come from
`lk analytics session traces RM_rAdRjVcBMwaG` and the worker log. The STT-B server log has no
per-message timing, so step 1 of §5 is needed to separate cause A from cause B.

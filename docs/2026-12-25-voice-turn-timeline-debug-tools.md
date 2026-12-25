# UI tools to see a voice turn on a timeline (words-4.8)

> Research note — 2026-12-25. Card "Prompt v4.8 flow".
> Goal: see on a UI where the time goes in one tutor turn — VAD, STT, LLM, TTS, the agent's
> speech, pauses and mutes — and compare different settings on real lessons.
> Status: research only. No code changed.

## TL;DR

1. **Use the LiveKit Cloud dashboard first. It needs no code.** words-4.8's STT-B and TTS-B run
   on the Mac. The agent job runs on a worker that connects to our LiveKit Cloud project: the Mac
   worker (`tutor-local`) or the Cloud worker. Both upload. The SDK (`@livekit/agents` 1.9.1) sends
   OpenTelemetry spans, the session audio and the transcript to LiveKit Cloud by default. The Mac
   log confirms it (§3.1). The session view shows each turn as a
   timeline: `user_speaking`, `eou_detection`, `llm_node`, `tts_node`, `agent_speaking`.
   Check that "Agent observability" is on in the project settings (§3.1).
2. **Then add our own events to the same trace.** The dashboard does not know the phone's mic
   mute, the phone's pause, the slow-STT voice pause, the model warm-up or the STT-B first/final
   text. The SDK exports its `tracer`, so a small change adds them as span events (§5, step 2).
3. **To compare settings, use the turn ledger that we already store.** Every turn already has
   `speechMs`, `sttFirstTextMs`, `sttFinalMs`, `endOfTurnDelayMs`, `llmTtftMs`, `ttsTtfbMs` and
   `e2eLatencyMs` in Supabase. A per-lesson waterfall plus p50/p90 numbers in feedback-tracker
   lets you put two lessons side by side (§5, step 3).

Do not add Langfuse, Jaeger or Grafana now. They show the same spans as the LiveKit dashboard, but
without the audio, and they add a service to run (§4).

## 1. What one turn looks like

These are the steps of one learner → tutor turn. The right column is where a timestamp exists today.

| # | Step | Signal today |
|---|------|--------------|
| 1 | Learner starts to speak (VAD) | `UserStateChanged → speaking`; `[timeline] user speaking`; ledger `speechStartSecs`; SDK span `user_speaking` |
| 2 | First words from the STT (interim) | `UserInputTranscribed`; ledger `sttFirstTextMs` |
| 3 | Learner stops (VAD) | `UserStateChanged → listening`; ledger `speechMs` |
| 4 | Final transcript from the STT | ledger `sttFinalMs`; `[timeline] stt final` |
| 5 | End of turn decided | ledger `endOfTurnDelayMs`, `transcriptionDelayMs`; SDK spans `eou_detection`, `eou_wait` |
| 6 | LLM request → first token | ledger `llmTtftMs`, `preemptiveAttempts`; SDK spans `llm_node`, `llm_request` |
| 7 | TTS request → first audio | ledger `ttsTtfbMs`; SDK spans `tts_node`, `tts_request` |
| 8 | Agent speaks | `AgentStateChanged → speaking`; SDK span `agent_speaking`; ledger `e2eLatencyMs` (step 3 → step 8) |
| 9 | Barge-in: voice pauses, then resumes or stops | `AgentFalseInterruption`; ledger `falseInterruptionResumed`, `interrupted` |

All ledger values are in ms from step 1 (`turn-ledger.ts`). `-1` means "not seen".

### 1.1 What no tool shows today

| Gap | Where it happens | Why it matters for 4.8 |
|-----|------------------|------------------------|
| Phone mic mute / unmute | `livekit.ts:529` `setMicrophoneEnabled(!muted)` | A muted track looks like silence. A "slow" turn can be a muted mic. |
| Phone pause / release (hold) | `PAUSE_CONTEXT` / `HELD_RESUME_PREFIX` in `agent.ts` | The tutor is interrupted on purpose. It is not a latency. |
| Slow-STT voice pause | `turnHandlingFor` with `finalLagMs` (STT-B 2100 ms) | The voice pauses on the VAD alone and waits up to 3.1 s for a final. This is the "tutor stops and waits" feeling. |
| Model warm-up | the `sleepers` wait before `session.start` | A cold TTS-B or STT-B can wait minutes. It is before the first turn. |
| STT stream internals | `listen-stt.ts`, `tts-b.ts` | The Node SDK has no `stt_request` span. STT-B endpoints on its own server VAD, so its lag is only in the ledger. |
| TTS-B queue wait | the semaphore in the TTS-B adapter (limit 2) | Later sentences wait in line. Gaps between sentences grow. |
| Silence added between sentences | `VoiceboxSynthesizeStream` / Qwen pauses | 250 ms / 600 ms of added silence looks like latency on a waveform. |

## 2. What the user feels, mapped to steps

| What you hear | Likely step | First number to look at |
|---------------|-------------|-------------------------|
| Long silence after I stop | 4 → 5 → 6 | `sttFinalMs − speechMs` (STT lag), then `endOfTurnDelayMs`, then `llmTtftMs` |
| Tutor starts, then stops for 2–3 s | 9 | `falseInterruptionResumed`, the slow-STT pause (§1.1) |
| Tutor talks over me | 1, 9 | the `user_speaking` start vs. `agent_speaking`; `minWords` / `minDuration` of the turn plan |
| Gaps between tutor sentences | 7 | TTS-B queue wait, added silence |
| First reply is very late | warm-up | `[worker] models awake after …ms` |

## 3. The tools

### 3.1 LiveKit Cloud — Agent observability (recommended, step 1)

**What it is.** The LiveKit Cloud dashboard has a session view for each agent session. It shows the
transcript, a recording of both sides, the logs and a trace timeline of the SDK's spans.

**Why it works for us with no code.** I read the installed SDK:

- `AgentSession.start({ record })` defaults to all on: `{ audio, traces, logs, transcript }`
  (`resolveRecordingOptions` in `voice/agent_session.js`). `agent.ts:466` calls
  `session.start({ agent, room: ctx.room })` with no `record`, so all four are on.
- `job.js` uploads only when the LiveKit URL is a Cloud URL (`observabilityUrl`, `isCloud`), or when
  `LIVEKIT_OBSERVABILITY_URL` is set. The Mac worker's `~/voice-worker/.env` has
  `LIVEKIT_URL=wss://…livekit.cloud`, so the Mac worker uploads too.
- Checked 2026-12-26: `~/Library/Logs/voice-worker/worker.log` has the line
  `Session report uploaded to LiveKit Cloud` for each recent lesson (for example room
  `RM_m3Swcq6VRX4V`). The upload works. What is left is to open the session in the dashboard.
- The spans the SDK makes: `agent_turn`, `user_turn`, `user_speaking`, `agent_speaking`,
  `eou_detection`, `eou_wait`, `llm_node`, `llm_request`, `tts_node`, `tts_request`,
  `function_tool`, `on_user_turn_completed`.

**What to check (needs your dashboard login).**

1. Open the LiveKit Cloud project → Settings. Find the "Agent observability" (or data/recording)
   setting. Turn it on if it is off.
2. Run one words-4.8 lesson. Open Sessions (or Agents → Sessions) and find the room.
3. Look at the trace view and the audio for the slow turns.

**Pros.** No code. Real audio next to the spans, so you hear the delay and see it. The same view
works for every version on the LiveKit provider.

**Cons.** Our own events are not there (§1.1). The Mac CPU load from the local STT-B and TTS-B
is not there either: spans show that a step was slow, not that the Mac was busy. The data leaves our system: learner audio and
transcript go to LiveKit. Cost: recordings $0.005/min and observability events $0.00003 each after
the plan's included amount (`docs/2026-09-11-livekit-claude-diy-provider.md` §9). Turn off what you
do not need with `record: { audio: false }` etc.

### 3.2 Custom events in the same LiveKit trace (recommended, step 2)

`@livekit/agents` exports `telemetry.tracer` (`telemetry/index.d.ts`). Spans and span events made
with it go into the same Cloud trace as the SDK's own spans. The events to add are the gaps in
§1.1:

| Event | Source in the worker |
|-------|---------------------|
| `mic.muted` / `mic.unmuted` | `ctx.room.on(RoomEvent.TrackMuted / TrackUnmuted)` for the learner's mic track |
| `phone.hold` / `phone.release` | the `LIVEKIT_STREAM.CONTEXT` handler (`PAUSE_CONTEXT`, `HELD_RESUME_PREFIX`) |
| `voice.paused` / `voice.resumed` | `AgentFalseInterruption` and agent state changes |
| `stt.first_text` / `stt.final` | the `UserInputTranscribed` handler (length only, never the words) |
| `models.warmup` span | around the `sleepers` wait |
| `tts.queue_wait` | the TTS-B semaphore wait, per sentence |

The worker already logs most of these as `[timeline]` lines. This step sends the same moments to
the trace. It is a small change in `agent.ts` and needs a `pnpm --filter voice-worker check` case.

### 3.3 Turn-ledger waterfall in feedback-tracker (recommended, step 3)

**What it is.** A page in `apps/feedback-tracker` (the operator's triage app, not the product) that
reads the stored turn ledger for one `conversation_id` and draws one horizontal bar per turn:
speech → STT final → end of turn → LLM first token → TTS first audio. Under it: p50 and p90 of each
segment for the lesson, plus the version, STT profile and turn plan.

**Why.** It is the only tool that compares lessons. "Play with different approaches" means: run
lesson A with one setting, lesson B with another, and compare the numbers. The data exists already:
`storeTurnLedger` writes it to Supabase (`packages/server/src/livekit-ledger.ts`, migration
`0020`), and `listTurnLedger` reads it.

**Pros.** Our data, our numbers, no new service. Works for old lessons too.

**Cons.** No audio. Turn-level only: it shows *that* the STT final was late, not the frames inside.
Needs an API route (`/api/v2/ops/...`, same posture as debug reports) and one page.

### 3.4 Perfetto / Chrome trace from the `[timeline]` log (fallback)

Convert the worker's `[timeline]` and `[ledger]` lines (or the `.local/ledger/*.jsonl` file) into
Chrome Trace Event JSON. Open it at `ui.perfetto.dev`. One track per lane: learner VAD, STT, LLM,
TTS, agent state, mute. Zero dependencies and fully local, so nothing leaves the Mac.

The Mac worker already writes `[timeline]` lines to `~/Library/Logs/voice-worker/worker.log`, so
the input exists today. Use this when you debug the Mac worker offline, or when you do not want
audio in LiveKit Cloud. It
is a one-file script outside the repo, or a `pnpm` script if it proves useful.

### 3.5 Tools I do not recommend now

| Tool | What it gives | Why not now |
|------|---------------|-------------|
| LangSmith | We already build a LiveKit lesson trace from the ledger (`langsmith-trace.ts`). Good for prompts and tokens. | Its trace view is a run tree, not lanes on a clock. No VAD, no audio. Keep it for LLM questions. |
| Langfuse (self-hosted or cloud) | OTel ingestion, a Gantt timeline of spans. | Same spans as LiveKit, no audio, and one more service plus a second tracer provider. |
| Jaeger / Grafana Tempo (local Docker) | OTel Gantt view. Good for a local dev loop. | Same as Langfuse. `setTracerProvider` replaces the Cloud upload, so you lose the LiveKit view unless you fan out. |
| Pipecat debug tools | A turn timeline. | Pipecat only. Our worker is LiveKit Agents. |
| LiveKit Agents Playground / `lk agent console` | Talk to the agent and see the transcript. | No timeline. Useful only to drive a test turn. |

## 4. Recommendation

Do steps 1 → 3 in order. Stop when you have the answer.

1. **Today, no code.** Check the LiveKit observability setting and look at one words-4.8 lesson in
   the session view. This alone shows LLM, TTS and end-of-turn time against the audio.
2. **Small worker change.** Add the §3.2 events (mute, hold, voice pause, STT first/final, warm-up,
   TTS queue wait) to the trace.
3. **Compare settings.** Build the §3.3 ledger waterfall with p50/p90 per lesson. Use it for A/B.

## 5. How to try different approaches and compare

The knobs we have, and the number that shows each effect:

| Knob | Where | How to change it | Watch |
|------|-------|------------------|-------|
| STT model | words-4.8 customization `sttModel`: local STT-B, gateway Whisper, Qwen3-ASR, Deepgram Flux | pick it on the phone before the lesson | `sttFinalMs − speechMs`, `e2eLatencyMs` |
| Turn plan (`patient` / `normal` / `eager`) | `turn-plans.ts`; the version's `turnPlan` | a new version or a customization field | `endOfTurnDelayMs`, "talks over me" moments |
| Slow-STT pause (`finalLagMs`, margin 1000 ms, pause after 500 ms) | `stt-profiles.ts`, `turn-plans.ts` | a new STT profile (see the profile-key decision below) | voice pauses, `falseInterruptionResumed` |
| Preemptive generation | `AgentSession` options | worker option per version | `preemptiveAttempts`, `llmTtftMs`, tokens |
| TTS voice / endpoint | TTS profile (`local-mac-tts-b` vs gateway TTS-B) | a new version | `ttsTtfbMs`, gaps between sentences |
| TTS-B concurrency cap (2) | TTS-B adapter semaphore | code | `tts.queue_wait` (after step 2) |
| Added sentence silence | Voicebox / Qwen stream | code | sentence gaps on the audio |

**A fair comparison.**

1. Change one knob at a time.
2. Read the same short script aloud in each lesson (about 10 turns), so turn length is similar.
3. Make sure the models are warm. A cold endpoint can take ~330 s and spoils the first turns.
4. Compare p50 and p90 of `e2eLatencyMs` and of each segment, not one turn.
5. Write the numbers in a dated doc in `docs/`.

**Project rule to respect.** A version picks its STT and TTS by a profile key that names the
model. There is no env override. To try a new STT or TTS setting, add a profile and a version. A
customization select (like `sttModel` in 4.8) is the way to switch on the phone.

## 6. Open questions

- Is "Agent observability" on in our LiveKit Cloud project, and on which plan? (Needs the dashboard.)
- Is it acceptable that learner audio goes to LiveKit Cloud? The operator is the only learner
  today. If not, use `record: { audio: false }` and keep traces only.
- Resolved on master (commit 9ea2d8c): `words-4.8.ts` now has `worker: "local"`, so every 4.8
  lesson goes to the Mac worker and its timings are comparable.

## 7. Read sessions and traces from the terminal (for you and for a coding agent)

The LiveKit CLI reads the same data as the dashboard: `lk analytics session` with `list`, `get`,
`traces`, `logs`, `transcript`, `metrics`, `events` and `recording`
([CLI and API reference](https://docs.livekit.io/reference/api/projects/sessions/observability/)).

Checked 2026-12-26 with `lk` 2.19.2 (Homebrew has 3.0.2):

- The configured project `tutor` has an API key and secret, but no `project_id`. So
  `lk analytics session list --experimental` fails with "selected project [tutor] is missing
  project_id".
- `traces`, `logs`, `transcript`, `metrics`, `events` and `recording` also need `--user-auth`.
  They act as a dashboard user with the Admin role. An API key is not enough.

To give the CLI (and an agent that runs it) access, do this once in your own terminal. It opens a browser:

1. `brew upgrade livekit-cli`
2. `lk cloud auth`. Log in and link the project. This writes the project id and a user token to
   `~/.livekit/cli-config.yaml`.
3. Test it: `lk analytics session list --user-auth`

Then, per lesson:

```bash
lk analytics session list --user-auth                       # find the session id
lk analytics session traces <session-id> --user-auth        # span tree: user_turn, llm_node, tts_node …
lk analytics session traces <session-id> --user-auth --json # the same, for a script or a waterfall
lk analytics session logs <session-id> --user-auth          # the worker's [timeline] and [ledger] lines
lk analytics session transcript <session-id> --user-auth
```

Warning: the user token has your Admin rights in the CLI, which include `lk agent delete` and
`lk room delete`. Let an agent run only the read commands above. `recording` downloads learner
audio. Keep that audio out of the repository.

### 7.1 Access to this project only

`lk cloud auth` signs the CLI in as you. Later commands then work "on the projects you can access"
(`lk cloud auth --help`), which means all your LiveKit projects, not only this one. An API key is
scoped to one project (`lk cloud auth --legacy-auth` claims one), but an API key cannot read
traces, logs or transcripts: those commands need `--user-auth`.

| Way | Scope | Traces and logs | When to use |
|-----|-------|-----------------|-------------|
| A second LiveKit account, invited as Admin to this project only, used for `lk cloud auth` | this project | yes | an agent debugs lessons often |
| Download the session archive in the dashboard (`traces.json`, `logs.json`, `metrics.json`, `chat_history.json`, `audio.oga`) and give the path | one session, no standing access | yes | a one-time investigation |
| The existing `tutor` API key | this project | no (rooms, `lk agent logs` of the Cloud agent only) | already set up |

To sign the CLI out later: `lk cloud auth --revoke`.

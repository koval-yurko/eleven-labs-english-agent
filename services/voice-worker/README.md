# LiveKit voice worker

This is the server process behind the mobile app's **LiveKit English tutor** (`words-4.0`).
It joins a learner's LiveKit room and runs the voice conversation:

```text
Mobile microphone → LiveKit → Deepgram speech recognition
                            → Claude tutor + collection tool
                            → ElevenLabs speech synthesis → LiveKit → mobile speaker
```

The worker uses Deepgram Flux with English/Russian language hints, our Claude adapter, and
ElevenLabs Flash v2.5. Turn-taking presets control how long it waits for the learner and when
speech can interrupt the tutor.

The web backend creates the room token and dispatch metadata: lesson instructions, model, voice,
turn plan, and a short-lived lesson grant. The worker registers as `tutor`, accepts the dispatch,
and handles the phone's kickoff, context updates, cancellation, and lifecycle signals.
It saves transcripts and per-turn usage/latency records through the backend and can call
`add_words_to_collection` with the learner's grant. It has no direct Supabase access.

**This deploys separately from the web backend on Vercel and the mobile app.** A Vercel deploy
does not deploy this worker. The worker must be running locally or on LiveKit Cloud for a
LiveKit lesson to connect.

## Where things live

| File | Purpose |
| --- | --- |
| `src/agent.ts` | Room lifecycle, phone controls, pipeline, transcript and ledger writes |
| `packages/llm/src/` (`@tutor/llm`) | the LLM adapters (Claude, OpenAI-compatible), `createLlmFor` and the tool definitions, shared with the eval |
| `src/pipeline.ts` | Deepgram STT and ElevenLabs TTS configuration |
| `src/turn-plans.ts` | `patient` (default), `normal`, `eager` turn-taking presets |
| `src/backend.ts`, `src/save-words-tool.ts` | Grant-authenticated backend calls |
| `src/turn-ledger.ts` | Per-turn token counts, timings, interruptions and errors |
| `src/speech-watch.ts` | Detects a reply the voice returned no audio for |
| `src/replay.ts` | Recorded learner audio replay for turn-plan evaluation |
| [`../../packages/shared/src/tutor/livekit-wire.ts`](../../packages/shared/src/tutor/livekit-wire.ts) | Shared worker/mobile/backend protocol |
| [`../../packages/server/src/agent/prompts/words-4.0.ts`](../../packages/server/src/agent/prompts/words-4.0.ts) | Versioned tutor prompt; sent by the backend at dispatch time |
| [`../../Dockerfile`](../../Dockerfile), [`../../livekit.toml`](../../livekit.toml) | Container build and existing cloud agent identity |

## Run locally

All commands below run from the **repository root**, unless stated otherwise.
Use Node 22 and the pnpm version pinned in the root `package.json` (currently 11.20.0).
Install the [LiveKit CLI](https://docs.livekit.io/reference/developer-tools/livekit-cli/)
when using console, simulation or deployment commands.

```sh
pnpm install --frozen-lockfile
cp services/voice-worker/.env.example services/voice-worker/.env
```

Fill the new `.env` using the existing project/vendor credentials:

| Setting | Purpose |
| --- | --- |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | Same LiveKit project as the backend; needed locally, injected by LiveKit Cloud in production |
| `ANTHROPIC_API_KEY` | Claude API access |
| `DEEPGRAM_API_KEY` | Speech recognition and synthesis (Aura-2) |
| `DASHSCOPE_API_KEY`, `QWEN_WORKSPACE_ID` | Only `words-4.1` / `words-4.2` (Alibaba Qwen-Audio TTS Plus) |
| `VOICEBOX_TTS_URL`, `VOICEBOX_STT_URL`, `VOICEBOX_API_KEY` | The Cloud worker through the tunnel: `VOICEBOX_TTS_URL` for the TTS profile `voicebox` (`words-4.3`), `VOICEBOX_STT_URL` for the STT profiles `voicebox-remote-<model>`; the key goes to both. `words-4.4` and `words-4.5` ignore all three and use the workers on `127.0.0.1` (`VOICEBOX_LOCAL_TTS_URL`, `VOICEBOX_LOCAL_STT_URL`) |
| `TTS_B_API_KEY` | Only `words-4.7` (TTS profile `tts-b-men-1`, TTS-B Qwen3-TTS on our gateway, sent as `x-api-key`) |
| `STT_B_API_KEY`, `SST_A_API_KEY` | Only our own STT endpoints (`words-4.7`): STT-B Whisper turbo (`custom-whisper-large-v3-turbo`) and STT-A Qwen3-ASR (`custom-qwen3-asr-1.7b`, the name has this spelling) |
| `LOCAL_API_KEY` | Only the `local-mac-*` profiles: STT-B Whisper turbo (`local-mac-stt-b`) and TTS-B "Men 1" (`local-mac-tts-b`), used by `words-4.8` (served by the Mac worker `tutor-local`) on the Mac at `models.kovalchuk.win`, sent as `x-api-key` |
| `LIVEKIT_AGENT_NAME` | Unset = `tutor`. Only the worker on the Voicebox Mac sets `tutor-local`; set it in the shell, not in `.env` |
| `ELEVENLABS_API_KEY` | Only `stt:check`; the worker no longer speaks with ElevenLabs |
| `LIVEKIT_GRANT_SECRET` | Must match the backend's value exactly |
| `API_BASE_URL` | Backend origin used for transcript/ledger/collection writes |

The worker reads **its own** `.env`, not `services/api/.env`. Shell environment variables take precedence.
Which TTS a lesson speaks with is the version's `tts` profile (`src/tts-profiles.ts`); to try another model, add a profile and a `words-4.N` module ([research](../../docs/2026-10-08-livekit-tts-candidates-qwen-gemini.md)).
See [`.env.example`](.env.example) for optional model and fixture overrides.

```sh
pnpm --filter voice-worker dev             # register a local worker; accept dispatched lessons
pnpm --filter voice-worker console         # text conversation
pnpm --filter voice-worker console:voice   # microphone/speaker conversation
```

### The worker on the Voicebox Mac (`words-4.4`)

`words-4.4` is `words-4.3` dispatched to the agent name `tutor-local` instead of `tutor`. A worker
that registers as `tutor` next to the Cloud worker gets real lessons at random, so the Mac worker
uses its own name and the Cloud worker keeps every other version:

```sh
LIVEKIT_AGENT_NAME=tutor-local pnpm --filter voice-worker start
```

It speaks through the Voicebox YK TTS worker on `127.0.0.1:17494` (`voicebox-local` profile), with no tunnel and no key.
Since Voicebox YK 0.8.0, TTS and STT run as separate processes: the TTS worker on `17494`, the STT worker
on `17495`, and the main server on `17593`, which refuses `/tts/*` and `/stt/ws` while it has workers.
Both `words-4.3` and `words-4.4` use the Voicebox voice "Men 1" (`VOICEBOX_PROFILE_ID`).
When it is not running, a `words-4.4` lesson gets no tutor. Research: Voice-Agent project,
`docs/2026-10-27-local-voice-worker-on-mac-research.md`.

`words-4.5` is `words-4.4` with the STT swapped too: the worker listens through Voicebox's own
`/stt/ws` on the STT worker (`127.0.0.1:17495`, `VOICEBOX_LOCAL_STT_URL`; `src/voicebox-stt.ts`) instead of Deepgram Flux.
A version names the model through its STT profile (`src/stt-profiles.ts`):

| `stt` | Voicebox model |
|---|---|
| `voicebox-qwen-asr-0.6b` | `qwen-asr-0.6B` (`words-4.5`) |
| `voicebox-qwen-asr-1.7b` | `qwen-asr-1.7B` |
| `voicebox-whisper-turbo` | `whisper-turbo` |
| `voicebox-whisper-base` | `whisper-base` |

Each model also has a tunnel profile, `voicebox-remote-<model>` (for example `voicebox-remote-qwen-asr-0.6b`),
for the Cloud worker: `VOICEBOX_STT_URL` and `VOICEBOX_API_KEY`. No version names one yet.

The model must be downloaded in Voicebox. It speaks with the Voicebox voice "Woman 2"
(TTS profile `voicebox-local-woman-2`, a fixed voice that `VOICEBOX_PROFILE_ID` does not change). Only the Mac worker serves it: the STT profiles never use the tunnel.

Research: `docs/2026-10-30-livekit-voicebox-plugins-node.md`.

Our own STT endpoints run behind the custom-models-inference gateways, so the Cloud worker serves them
(`words-4.7`; the learner picks one in the version's options):

| `stt` | Endpoint | Plugin |
|---|---|---|
| `custom-whisper-large-v3-turbo` | STT-B Whisper large-v3 turbo, streaming `WS /v1/listen` | `src/listen-stt.ts` |
| `custom-qwen3-asr-1.7b` | STT-A Qwen3-ASR 1.7B, batch `POST /v1beta/interactions` (each turn after the VAD hears its end) | `src/interactions-stt.ts` |

Both scale to 0: the worker holds `tutor.ready` until `/health` answers (STT-A also makes one warm-up
transcription) and shows `tutor.warmup` meanwhile; STT-A gets a `/health` every 4 min while a lesson is
open.

On that Mac it runs as a LaunchAgent (`win.kovalchuk.voice-worker`), managed by
[`scripts/local-worker.sh`](scripts/local-worker.sh), never from a Git checkout:

```sh
install -m 600 services/voice-worker/.env ~/voice-worker/.env   # once; the worker's secrets
services/voice-worker/scripts/local-worker.sh deploy "$PWD"      # copy → ~/voice-worker/releases/<sha>, install, restart, wait for registration
services/voice-worker/scripts/local-worker.sh status | logs | restart | stop | start | rollback
```

A push to `master` deploys it the same way through
[`deploy-voice-worker-local.yml`](../../.github/workflows/deploy-voice-worker-local.yml) on the
self-hosted runner (`actions-runner/`). Logs are in `~/Library/Logs/voice-worker/worker.log`.
After changing `~/voice-worker/.env`, run `deploy` again (it copies the file into the release).

Without dispatch metadata or a fixture, console mode uses a small diagnostic prompt, not the
real lesson prompt. To use a real prompt with sample vocabulary:

```sh
mkdir -p services/voice-worker/.local
pnpm --filter @tutor/server --silent dispatch:fixture > services/voice-worker/.local/dispatch.json
DISPATCH_METADATA_FILE=.local/dispatch.json pnpm --filter voice-worker console:voice
```

That fixture has no lesson grant, so it does not persist sessions or expose the collection tool.
Local audio, fixtures and ledgers stay in the gitignored `services/voice-worker/.local/` directory.

## Check changes

```sh
pnpm --filter voice-worker typecheck
pnpm --filter voice-worker lint
pnpm --filter voice-worker check
pnpm --filter @tutor/shared typecheck
pnpm --filter @tutor/shared lint
pnpm check:shared
```

These are offline checks. `stt:check`, `replay` and cloud audio simulations call real
services and consume usage. Replay needs real learner clips; see the
[completion checklist](../../docs/2026-09-25-livekit-completion-checklist.md).

## Deploy after changes

The existing production agent is `tutor` (`CA_snjh6ZRrzUh7`) in `eu-central`.
The repository-root `livekit.toml` selects it. **Use `deploy`, not `create`, for updates.**

1. Run the checks above.
2. Authenticate the CLI to the existing project with `lk cloud auth` if needed.
3. From the repository root, deploy and inspect the result:

   ```sh
   lk agent deploy . --skip-sdk-check --yes
   lk agent status
   lk agent logs
   ```

Use CLI 2.18.8, the version used for this deployment and pinned in CI. Its SDK discovery looks
at the root `package.json`, while our SDK is in `services/voice-worker`; `--skip-sdk-check` bypasses
that discovery mismatch. It does not skip our typechecks, tests or Docker build.

LiveKit uploads the root build context and builds the Linux image remotely. No local Docker
build is needed. The context must be the repository root because the lockfile and shared package
are outside this app. The container runs TypeScript with `tsx`; there is no separate emitted-JS
build. Installed executables are invoked directly after dependency installation to avoid pnpm
re-resolving the pruned workspace.

Existing cloud runtime secrets survive a code deploy. Local `.env` files are excluded from the
build context. To update secrets separately:

```sh
pnpm env:push --target worker                  # inspect the proposed changes
pnpm env:push:apply --target worker --secrets  # apply values from the worker's .env
```

The second command sends the registered values to LiveKit and restarts the worker; `--secrets`
includes existing write-only values. `LIVEKIT_URL` and project credentials are runtime-injected
and are not uploaded by this sync. Do not change the grant secret on only one side.

After deployment, run a short mobile lesson and check the transcript/ledger write-back. A `Running`
status confirms the deployment, not the full lesson flow. `Sleeping` is not a failed deployment
either: on the Build plan the agent scales to zero when idle and the next dispatch wakes it, which
measured ~19 s to the join against ~1 s warm. The phone waits 45 s for `tutor.ready` for that
reason (`docs/2026-10-01-livekit-cold-start-ready-timeout.md`).

A prompt-only edit under `packages/server/src/agent/prompts/` needs a backend deployment: the prompt is
sent with each new lesson. Worker logic, turn plans, dependencies and shared protocol changes
need a worker deployment. Protocol changes may also require coordinated backend/mobile releases.

## Automatic deployment on pushes to master

[`.github/workflows/deploy-voice-worker.yml`](../../.github/workflows/deploy-voice-worker.yml)
implements this:

1. A push to `master` touching the worker, shared package, build inputs or workflow runs checks.
2. If all checks pass, CI deploys the existing agent from the repository root.
3. Deployments are serialized; an active remote build is not canceled by a newer push.

Unrelated backend/mobile source changes do not redeploy the worker. Their manifests and the root
lockfile do trigger it because they are Docker build inputs. You can also use **Actions → Deploy
voice worker → Run workflow**, selecting `master`. Other branches cannot deploy through this workflow.

### One-time GitHub setup

Add these **repository Actions secrets** in
[Settings → Secrets and variables → Actions](https://github.com/koval-yurko/eleven-labs-english-agent/settings/secrets/actions):

- `LIVEKIT_URL`
- `LIVEKIT_API_KEY`
- `LIVEKIT_API_SECRET`

Use credentials for the same project named in root `livekit.toml`. These grant CI deployment
access. Anthropic, Deepgram, ElevenLabs and lesson-grant secrets already live in LiveKit Cloud;
CI does not need copies of them or a `SECRET_LIST`.

Commit and push the workflow, this README, root `livekit.toml`, and the related worker/build changes
to `master`. Automatic deployment becomes usable once those files and the three GitHub secrets
are present. Missing credentials fail the workflow with their names, without printing values.

The workflow runs the CLI directly because this monorepo needs `--skip-sdk-check`, which the
standard action does not expose as an input. It downloads the pinned official CLI release and
verifies its published checksum. See [LiveKit deployment documentation](https://docs.livekit.io/deploy/agents/managing-deployments/).

## Status and remaining validation

The cloud worker has completed an impaired-audio smoke test and an existing-word tool exercise.
This does not complete the spike's release gates: phone tests, recorded-corpus tuning, blind
quality comparison, load testing and the full invoice-based cost measurement remain.

See the [task plan](../../docs/2026-09-20-livekit-spike-task-plan.md) and
[completion checklist](../../docs/2026-09-25-livekit-completion-checklist.md) for evidence and blockers.

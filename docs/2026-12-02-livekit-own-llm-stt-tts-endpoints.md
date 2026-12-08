# A LiveKit voice agent on our own LLM, STT and TTS endpoints — the interfaces

Date: 2026-12-02. Scope: `services/voice-worker` (Node, `@livekit/agents` 1.9.1).

Question: what must each of our own endpoints (LLM, STT, TTS) expose, so that the LiveKit worker
can use it? And what must the worker contain for each one?

Sources: the 1.9.1 typings in `services/voice-worker/node_modules/@livekit/agents/dist/{llm,stt,tts}/*.d.ts`,
and the 4 adapters that this repo already has (`claude-llm.ts`, `voicebox-stt.ts`, `voicebox-tts.ts`,
`qwen-tts.ts`). Earlier research: `docs/2026-09-11-livekit-claude-diy-provider.md` (the pipeline),
`docs/2026-10-30-livekit-voicebox-plugins-node.md` (Voicebox STT/TTS ports).

## 0. Summary

1. LiveKit does not call our endpoints directly. The worker calls them through 3 TypeScript
   classes: `llm.LLM`, `stt.STT` and `tts.TTS`. Each one is an **adapter** (a plugin): it changes
   our wire protocol into the events that `voice.AgentSession` reads.
2. So "the interface" has 2 layers for each model:
   - **Layer A, the wire contract**: the HTTP or WebSocket API that our endpoint serves.
   - **Layer B, the adapter contract**: the LiveKit class that the worker implements over layer A.
3. We already have one working custom adapter for each model. The pattern is proven:
   - LLM: `ClaudeLLM` (`claude-llm.ts`, ~250 lines).
   - STT: `VoiceboxSTT` (`voicebox-stt.ts`, ~430 lines, WebSocket streaming).
   - TTS: `VoiceboxTTS` (`voicebox-tts.ts`, ~500 lines, WebSocket streaming) and `QwenTTS`.
4. The quickest path for a new endpoint: make it speak an existing protocol.
   - LLM: OpenAI Chat Completions with SSE streaming and tool calls.
   - STT and TTS: the Voicebox WebSocket protocols (§2.2, §3.2). Then the adapters need only a
     new profile entry, not new code.
5. The LLM had no profile registry: `agent.ts` always built `ClaudeLLM`. **Closed on 2026-12-02**
   by commit `74fdce6`: `llm-profiles.ts` and `openai-compat-llm.ts` (`OpenAiCompatLLM`, profile
   `custom-qwen3-32b`, env `CUSTOM_LLM_URL` and `CUSTOM_LLM_API_KEY`).

## 1. LLM

### 1.1 What the session needs (adapter contract, layer B)

Extend `llm.LLM` and `llm.LLMStream` from `@livekit/agents`.

| Member | Rule |
|---|---|
| `label(): string` | Abstract. A name for logs and metrics. |
| `get model()`, `get provider()` | Used in metrics. Override them. |
| `chat({ chatCtx, toolCtx, connOptions, toolChoice, parallelToolCalls, extraKwargs }): LLMStream` | Abstract. Changes `chatCtx.items` (system, user, assistant, function call, function output) into the request. Returns a stream at once; the network call starts in `run()`. |
| `_prewarmImpl(signal)` | Optional. Open the connection early. |
| `LLMStream.run(): Promise<void>` | Abstract. Puts `ChatChunk` items into `this.queue`. |

A `ChatChunk` is `{ id, delta?: { role: "assistant", content?, toolCalls?: FunctionCall[] }, usage? }`.
The stream must:

1. Put each text delta as soon as it arrives. The TTS starts on the first sentence, so the
   time to first token is the most important number in the voice loop.
2. Put a tool call as `llm.FunctionCall.create({ callId, name, args })` with `args` as a JSON string.
   The session runs the tool and calls `chat()` again with the result.
3. Put one `usage` chunk at the end (`promptTokens`, `completionTokens`, `promptCachedTokens`).
   The turn ledger reads it.
4. Stop when the session aborts the stream (barge-in). Honour `connOptions.timeoutMs`.
5. Throw `APIConnectionError`, `APITimeoutError` or `APIStatusError` with `retryable`. Set
   `retryable: false` after the first token: a retry would speak the text two times
   (`claude-llm.ts` does this).

### 1.2 What our endpoint must serve (wire contract, layer A)

Recommended: **OpenAI Chat Completions**, `POST /v1/chat/completions`. vLLM, SGLang, llama.cpp
server, Ollama, TGI and LiteLLM all serve it.

| Need | Field |
|---|---|
| Token streaming | `stream: true`, Server-Sent Events, `choices[0].delta.content` |
| Tools | `tools: [{ type: "function", function: { name, description, parameters } }]`, `tool_choice`; streamed back in `delta.tool_calls[i].function.arguments` |
| Usage | `stream_options: { include_usage: true }`, the last chunk holds `usage` |
| Cancel | The server stops the generation when the client closes the connection |
| Auth | `Authorization: Bearer <key>` |

The tutor uses 2 tools today: `add_words_to_collection` (`save-words-tool.ts`) and
`lesson_complete` (`lesson-complete-tool.ts`, chunked lessons only). **An endpoint without tool
calls loses both.** Check that the model and its chat template support tool calls before you
choose it.

Other formats are possible (Anthropic Messages, a custom SSE). Each one needs its own adapter,
like `ClaudeLLM`.

### 1.3 Adapter options

| Option | Work | Note |
|---|---|---|
| A. `@livekit/agents-plugin-openai`, `new openai.LLM({ baseURL, apiKey, model })` | Add the package at the same version as `@livekit/agents` (1.9.1) | Not installed today. Verify its tool-call and usage handling against our endpoint before we use it. |
| B. Our own `OpenAiCompatLLM extends llm.LLM`, a copy of the `ClaudeLLM` structure over `fetch` + SSE (or the `openai` npm client with `baseURL`) | ~200 lines | Full control of retries, usage and the `onCompletion` hook that `agent.ts` uses for the turn ledger and auto-continue. |

Recommendation: B. `ClaudeLLM` already shows the full pattern, and `agent.ts` depends on
`onCompletion` and `maxTokens`, which a stock plugin does not have.

### 1.4 Worker change: an LLM profile registry (done, commit `74fdce6`)

Today `metadata.llm` (`packages/shared/src/tutor/livekit-wire.ts:186`, from
`PromptVersion.llm` in `packages/server/src/agent/prompts/types.ts:64`) is a Claude model id, and
`agent.ts:168-257` always builds `ClaudeLLM`. To pick a custom LLM per prompt version:

1. Add `llm-profiles.ts` with the same shape as `tts-profiles.ts`: `label`, `secrets`, `accepts`,
   `create()`. Keep `create()` able to take `onCompletion` and `maxTokens`.
2. Resolve `metadata.llm` there. An unknown id falls back to Claude and logs it, like STT and TTS.
3. Name the exact model in the profile key (project decision: profiles name the model, no env
   override for it). Example: `custom-qwen3-32b`.

The system prompt and the prompt caching in `claude-request.ts` are Anthropic-only. A custom LLM
needs its own request builder. Prefix caching on vLLM or SGLang is automatic and needs no markers.

## 2. STT

### 2.1 What the session needs (adapter contract, layer B)

Extend `stt.STT` and `stt.SpeechStream`.

| Member | Rule |
|---|---|
| `constructor` → `super({ streaming, interimResults })` | The capabilities. `streaming: true` is needed for live use; otherwise see §2.3. |
| `label`, `get model()`, `get provider()` | Logs and metrics. |
| `_recognize(buffer, abortSignal): Promise<SpeechEvent>` | Abstract. Batch: all audio in, one `FINAL_TRANSCRIPT` out. |
| `stream({ connOptions }): SpeechStream` | Abstract. Live recognition. |
| `prewarm()` | Optional. Load the model during the greeting. |
| `SpeechStream` constructor → `super(stt, sampleRate, connOptions)` | Give the sample rate your server wants. The base class then resamples every frame. |
| `SpeechStream.run()` | Abstract. Read `this.input` (audio frames and `FLUSH_SENTINEL`), put `SpeechEvent`s into `this.queue`. |

The events, in order for one utterance:

1. `START_OF_SPEECH` — the learner started to speak. It drives barge-in.
2. `INTERIM_TRANSCRIPT` (0 or more) — the text so far. Optional, but it makes the
   interruption and the turn detector faster.
3. `FINAL_TRANSCRIPT` — the text that will not change, with `language`, `startTime`, `endTime`.
4. `END_OF_SPEECH` — the learner stopped. With the STT turn mode, this ends the user turn.

**Pitfall (project memory):** the Node SDK 1.9.1 never flushes an STT stream at the end of
speech that the session VAD hears. The Python SDK does (`manual_flush`). So our STT endpoint
must do its own endpointing (a server VAD) and send `final` + `speech_end` without a flush.
Otherwise the learner's turn never ends.

### 2.2 What our endpoint must serve (wire contract, layer A)

Recommended: a **WebSocket** with the same protocol as Voicebox `/stt/ws`. `VoiceboxSTT` then
works with only a new profile.

| Direction | Message |
|---|---|
| client → server | `{"type":"start","sample_rate":16000,"vad":true,"interim":true,"interim_interval_ms":500,"max_segment_s":30,"model"?,"language"?}` |
| server → client | `{"type":"ready","capabilities":{"interim_results":true}}` or `{"type":"error","message":…}` |
| client → server | Binary frames: PCM16 little-endian, mono, 16 kHz |
| client → server | `{"type":"end_segment"}` (close the open segment now), `{"type":"end"}` (no more audio) |
| server → client | `speech_start`, `interim` (the full segment text so far, not a delta), `final`, `speech_end`; each with `segment_id`, `text`, `language`, `start_s`, `end_s` |
| server → client | `{"type":"end"}`, then close |

Auth: `Authorization: Bearer <key>` on the upgrade request.

Requirements that are not in the message list:

- The server VAD closes a segment after about 500 ms of silence. This value sets the reply delay.
- The language is detected per segment. Learners answer in English and in Russian.
- An `error` after `ready` concerns one segment. The socket stays open.
- Time to `final` after the end of speech: target < 300 ms.

### 2.3 Adapter options

| Option | Work | Note |
|---|---|---|
| A. Serve the Voicebox protocol (§2.2), reuse `VoiceboxSTT` | 1 profile entry in `stt-profiles.ts` | Best. Streaming, interim text, server endpointing. |
| B. A different streaming protocol (for example Deepgram-style or OpenAI Realtime transcription) | A new `stt.STT` adapter, about 300–400 lines, `voicebox-stt.ts` is the template | Use only if the endpoint already exists with that protocol. |
| C. Batch only: `POST` a WAV, get text back (for example OpenAI `/v1/audio/transcriptions`, Whisper servers) | An adapter with `streaming: false` and `_recognize()`, wrapped in `new stt.StreamAdapter(myStt, vad)` | Needs a VAD in the worker (`@livekit/agents-plugin-silero`, not installed). No interim text. Slower: the upload and the decode start only after the VAD hears the end of speech. |

## 3. TTS

### 3.1 What the session needs (adapter contract, layer B)

Extend `tts.TTS`, and `tts.SynthesizeStream` and/or `tts.ChunkedStream`.

| Member | Rule |
|---|---|
| `constructor` → `super(sampleRate, numChannels, { streaming })` | The audio format that our endpoint sends. The adapter does not resample: send what you declare. |
| `label`, `get model()`, `get provider()` | Logs and metrics. |
| `synthesize(text, connOptions, abortSignal): ChunkedStream` | Abstract. One complete text in, audio out. |
| `stream({ connOptions }): SynthesizeStream` | Abstract. Text pieces in as the LLM writes them, audio out. Throw when `streaming` is false. |
| `prewarm()` | Optional. Load the voice early. |
| `SynthesizeStream.run()` | Read `this.input` (text and `FLUSH_SENTINEL`), put `SynthesizedAudio` into `this.queue`. |

`SynthesizedAudio` is `{ requestId, segmentId, frame: AudioFrame, deltaText?, final }`. Use
`AudioByteStream` to cut raw PCM bytes into frames. Put `final: true` on the last frame of a
segment.

Barge-in: the session aborts the stream. The adapter must stop the server at once (send `cancel`
and close). Otherwise the next reply waits behind the old one (measured on Voicebox: 0.32 s → 1.56 s,
`voicebox-tts.ts` header).

### 3.2 What our endpoint must serve (wire contract, layer A)

Recommended: a **WebSocket** with the same protocol as Voicebox `/tts/ws`. `VoiceboxTTS` then
works with only a new profile.

| Direction | Message |
|---|---|
| client → server | `{"type":"start","profile_id":…,"language":"en","model_size":…,"interval_ms":320}` |
| server → client | `{"type":"ready","sample_rate":24000,"channels":1}` (the adapter refuses other formats) |
| client → server | `{"type":"text","text":…}` (many), `{"type":"flush"}`, `{"type":"end"}`, `{"type":"cancel"}` |
| server → client | Per sentence: `segment_start` (with its `text`), binary PCM16 LE frames, `segment_end`; at the end, `end` |

Requirements:

- The server splits the text into sentences and starts each sentence when it is complete.
- Audio streams as the model makes it. Target time to first audio: < 300 ms.
- One socket carries one reply. `qwen-socket-pool.ts` keeps the next socket open and started.
- Silence between sentences is added in the worker (`speech-segments.ts`). The server needs no
  SSML.

### 3.3 Adapter options

| Option | Work | Note |
|---|---|---|
| A. Serve the Voicebox protocol (§3.2), reuse `VoiceboxTTS` | 1 profile entry in `tts-profiles.ts` | Best. Text streams in, audio streams out. |
| B. HTTP, one request per sentence, audio streamed in the response (for example OpenAI `/v1/audio/speech` with `response_format: "pcm"`) | `streaming: false` + `ChunkedStream`; the session wraps it in `tts.StreamAdapter` and calls it once per sentence. `VoiceboxTTS` `http` transport is the template | Simple. Each sentence pays one HTTP round trip. Limit the requests in flight (`gate.ts`, `MAX_IN_FLIGHT = 2`), because the stream adapter starts all sentences at once. |
| C. A different streaming protocol | A new adapter, `voicebox-tts.ts` or `qwen-tts.ts` is the template | Use only if the endpoint already exists with that protocol. |

## 4. Deployment and network

1. **Where the worker runs decides what it can reach.** A LiveKit Cloud worker cannot reach
   `127.0.0.1`. A local Mac worker can.
2. A tunnel for a Cloud worker must pass the WebSocket paths. Today the Voicebox tunnel gate passes
   only `/tts/*`, so Voicebox STT works only from the Mac worker (project memory). Open `/stt/*`
   on the gate, or put the endpoint on a public host, before a Cloud worker uses a custom STT.
3. Cloudflare closes an idle WebSocket after about 100 s. The socket pool retires a parked socket
   after 60 s.
4. Secrets: each profile lists its env vars in `secrets`. A missing one fails at session start
   with its name. Push them with `pnpm env:push --target worker` (see the `lk` pitfall in project
   memory for this Mac).
5. Latency budget for one turn (STT final + LLM first token + TTS first audio): aim for < 1 s.
   Each self-hosted model on one GPU serves one request at a time. Check concurrency before more
   than one learner uses it.

## 5. Recommended path

1. **TTS:** make the endpoint speak the `/tts/ws` protocol (§3.2). Add a profile in
   `tts-profiles.ts` with its URL and key env vars. Zero adapter code.
2. **STT:** make the endpoint speak the `/stt/ws` protocol (§2.2), with server VAD. Add a profile in
   `stt-profiles.ts`. Zero adapter code.
3. **LLM:** serve OpenAI Chat Completions with streaming and tool calls (§1.2). Write
   `OpenAiCompatLLM` (§1.3 B) and `llm-profiles.ts` (§1.4). About 300 lines with the check.
4. Add a new prompt version (`words-4.N`) that names the 3 profiles, run `pnpm sync:agents`, and
   commit the lockfile.
5. Test each adapter alone first: `pnpm --filter voice-worker check` holds the adapter checks. A live
   smoke script is temporary: keep it out of the repository (`.local/` or `/tmp`) and delete it after
   the test. End it with `process.exit` (the resampler keeps Node alive).

If an endpoint already exists with a different protocol, write the adapter for it instead
(§2.3 B/C, §3.3 B/C). The existing adapters are the templates.

## 6. Checklist per endpoint

| | LLM | STT | TTS |
|---|---|---|---|
| Transport | HTTP + SSE | WebSocket | WebSocket (or HTTP per sentence) |
| Input | messages + tools | PCM16 LE mono 16 kHz | text pieces |
| Output | text deltas, tool calls, usage | speech_start / interim / final / speech_end | PCM16 LE mono, declared rate (24 kHz today) |
| Must stream | yes | yes | yes (or per sentence) |
| Endpointing | — | on the server (Node SDK does not flush) | — |
| Cancel | close the connection | `end` / close | `cancel` / close |
| Auth | Bearer | Bearer on upgrade | Bearer on upgrade |
| Warm-up | optional | `start` → `ready` loads the model | `POST /tts/warmup` or a pooled `start` |
| Worker file | new `llm-profiles.ts` + adapter | `stt-profiles.ts` entry | `tts-profiles.ts` entry |

## 7. Fit check: LLM-A Gemma 4 12B (2026-12-03)

Source: the OpenAPI spec behind https://storage.googleapis.com/custom-models-inference-ui/api.html
(`api/llm-a-gemma4.json` and `models.json` in the same bucket). Not tested live: this machine has
no key for the gateway (`GET /health` without a key returns 401).

What the endpoint is: Gemma 4 12B (QAT, 4 bit) on vLLM, behind a Google API Gateway in
`europe-west1`. Model name `gemma-4-12b`, context 32768 tokens, `max_tokens` 1024. Platforms:
`<gateway>/modal` (default) and `<gateway>/runpod`. Routes: `POST /v1/chat/completions`
(OpenAI format, SSE with `stream: true`) and `GET /health` (wake-up).

| Need (§1.2) | Spec says | Status |
|---|---|---|
| Chat Completions + SSE text deltas | Yes | OK |
| Base URL | `https://llm-a-gemma4-727725416031.europe-west1.gateway.dev/modal/v1` as `CUSTOM_LLM_URL` | OK |
| Auth | `x-api-key: <key>` header | **Gap.** `OpenAiCompatLLM` sends only `Authorization: Bearer`. Needs a header option (small change). |
| Tools (`tools`, `tool_choice`, `delta.tool_calls`) | Not in `ChatRequest` | **Unknown.** vLLM serves tools only when it starts with `--enable-auto-tool-choice` and a tool parser. The gateway may also drop or refuse extra fields. Test with a real key. Without tools, the tutor cannot save words or end a chunked lesson. |
| Usage (`stream_options.include_usage`) | Not in the spec; the non-stream response has `usage` | Probably OK (vLLM supports it). Test. If it is missing, the turn ledger shows 0 tokens; the lesson still works. |
| Cancel on barge-in | Not stated | Probably OK: vLLM stops when the client closes. |
| Cold start | Scales to 0. The first call after idle time gets `429` + `Retry-After: 30` for 1–5 minutes | **Gap for a live lesson.** The framework retries a 429 3 times, 2 s apart (`DEFAULT_API_CONNECT_OPTIONS`), so the reply fails after about 6 s. Call `GET /health` when the lesson is dispatched (or before), and do not start the lesson until it answers 200. |
| Profile key | The project rule: the key names the model | Add `custom-gemma-4-12b` → model `gemma-4-12b`. |

Verdict: **yes, as a test LLM, after 2 small changes and 1 live check.**

1. Add an auth-header option to `OpenAiCompatLLM` (or a per-profile `headers`), and a
   `custom-gemma-4-12b` profile that sends `x-api-key`.
2. Wake the endpoint with `GET /health` at session start (`_prewarmImpl` is the place), and accept
   that the first lesson after an idle time waits up to 5 minutes.
3. With a real key, stream 1 request with the 2 tutor tools. If no `tool_calls` come back, ask the
   endpoint owner to start vLLM with tool calling, or the lesson runs without its tools.

A 12B model at 4 bit will follow the tutor prompt less well than Claude Sonnet. Compare 1 real
lesson before any learner uses it.

### 7.1 Live result (2026-12-03)

Built: `OpenAiCompatLLM` options `apiKeyHeader` and `wakeUrl` (the wake-up repeats on 429 and 503
until another status) and profile `custom-gemma-4-12b` (secret `GEMMA_API_KEY`). A one-off script
sent real calls through that profile with the 2 tutor tools; it was not kept (the evaluation card
covers real calls). Results:

| Test | Result |
|---|---|
| Cold start (`GET /health` after idle) | 228 s, then 200. Warm: about 0.45 s. |
| Request **with** the 2 tutor tools | **HTTP 400:** `"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set`. Every lesson request has tools, so a lesson on this profile gets no reply. |
| Request without tools | Works. Time to first token 362 ms (warm) to 1884 ms (first call after the wake-up); 1.2–2.7 s for a 25-token reply. Usage comes back (79 in / 25 out). |
| Reply quality (1 sample) | On topic and short: "Hello! I am happy to help you today. Let's start with our first word. The word is reluctant." |

**Blocker for tools:** the endpoint owner must start vLLM with `--enable-auto-tool-choice` and the
tool-call parser for Gemma.

**Workaround in place (2026-12-03):** `OpenAiCompatLLM` option `toolCalling: false` sends no `tools`
and no `tool_choice`, and `custom-gemma-4-12b` sets it. Live check through the profile with both
tutor tools attached: no HTTP 400, time to first token 3.1 s on the first call after a 323 s cold
start, a short on-topic reply. A lesson on this profile runs without saving words and without
`lesson_complete`; a chunked lesson still stops at `maxRun`. Remove `toolCalling: false` when the
server has tool calling. Note: this cold start (323 s) is close to the wake-up limit of 6 min.

### 7.2 Tool calling enabled on the server (2026-12-04)

The spec now lists `tools` and `tool_choice`. `toolCalling: false` is removed from the profile, so
a lesson sends both tutor tools again. Live results through the profile, real tool definitions,
fake backend (cold start before them: 325 s, `/health` 429 at 294 s, then 200):

| Case | Result |
|---|---|
| Greeting | Text only, no tool. Time to first token 3.0 s (first call after the wake-up). |
| "Please save the word 'serendipity'" | `add_words_to_collection({"words": ["serendipity"]})`, no text. 1.3 s. |
| Same chat + the tool result | Short confirmation in text, then back to the lesson. Time to first token 0.66 s. |
| "That's all for today. Goodbye!" | **Fails.** Goodbye text, then no `lesson_complete`. |

**The failure:** `lesson_complete` asks for text first and the call after it ("Call this once,
after your closing wrap-up"). After the text, Gemma goes into a loop: it streams the word
`thought` again and again in `delta.reasoning` until `max_tokens` (`finish_reason: length`) and
never emits the tool call. 5 of 5 raw runs with a 200-token cap did this; in 1 run through the
adapter without a cap, the loop also leaked into `content` as `£thought` lines and ran for 300 s
(the gateway deadline). A minimal prompt where the model calls the tool **without** text first
works (`finish_reason: tool_calls`, usage returned). Sending
`chat_template_kwargs: {"enable_thinking": false}` does not change it (6 of 6 runs looped).

Impact on a lesson:

- Saving words works.
- A chunked lesson never gets `lesson_complete`, so it stops only at `maxRun`, and the goodbye
  turn can run to the token cap; if the loop leaks into `content`, the TTS speaks it.
- `OpenAiCompatLLM` ignores `delta.reasoning`, so the loop is not spoken while it stays there.

Fix on the server side (endpoint owner): the Gemma 4 chat template / reasoning parser in vLLM must
let the model emit a tool call after text in the same reply (or turn off its thinking channel). Our
side could instead make the goodbye a tool-only reply, but that changes the tool's contract for
every model; not done.

### 7.3 Retest after the server fix (2026-12-05)

Owner fix in custom-models-inference#1 (issue still open): image `llm-a-gemma4-12b-vllm:0.2.1` with
a logits processor that bans the thought-channel token after the first generated token, and an
output cap of 4096 tokens. The owner reports 3 of 3 passes on `/modal` and `/runpod`. Our retest on
`/modal` (cold start 239 s):

| Test | Result |
|---|---|
| Greeting, save request, answer after the tool result (through the profile) | ✅ all as expected; time to first token 2.2 s, then 0.5–0.6 s |
| Goodbye through the profile, real tool definitions, 5 runs | ⚠️ 3 of 5: text + `lesson_complete({})`. 2 of 5: no tool call, the text ends with the literal string `[lesson_complete]` |
| The issue's exact request, raw, 5 runs | ⚠️ 4 of 5: text + `lesson_complete`, `finish_reason: tool_calls`. 1 of 5: text, then whitespace to the 200-token cap, no tool call |
| The "thought" loop | ✅ gone: no `reasoning` text in any run; a goodbye takes about 1.3 s |

So the loop is fixed, but the text → tool call order still fails in 20–40 % of runs. The literal
`[lesson_complete]` is the worse case for a lesson: the TTS speaks it, and the lesson does not end.
The owner's comment names the native Gemma 4 order: tool call first, text after the tool result.
`lesson_complete` asks for the opposite (text first), so a reliable fix may need that order on our
side, for this profile.

### 7.4 Our side: `lesson_complete` in tool-first order for Gemma (2026-12-05)

`lessonCompleteTool(callbacks, { toolFirst: true })`: the description asks for the call **before**
the wrap-up, with no text in the same reply. The tool stops further chunks at once and returns an
instruction, so LiveKit runs a follow-up reply on the **same** speech handle (`ownedSpeechHandle` in
`agent_activity`); that reply is the wrap-up. The lesson ends when that handle is done, and not if
the learner talked over the goodbye. Only `custom-gemma-4-12b` sets `endLessonToolFirst`; Claude
versions keep the default order (call after the wrap-up, no follow-up reply). `check.ts` covers both
orders and that only the Gemma profile is tool-first.

Live, 5 runs each (fake backend, the real tool):

| System prompt | Result |
|---|---|
| With the chunked-lesson sentence that asks for the old order (`podcast-lesson-chunked.ts:74`) — what a real chunked lesson sends | ✅ 5 of 5: `lesson_complete` with no text, then one clean wrap-up, no further tool call |
| Without that sentence | ⚠️ 5 of 5 call `lesson_complete`, but with a goodbye before the call **and** another after the tool result: the learner hears 2 goodbyes. The lesson still ends. |

So for the chunked lessons that use `lesson_complete` today, the order is reliable. A future Gemma
prompt version should keep a sentence about ending the lesson, or reword it to the tool-first order.

### 7.5 Cold start with wake-up progress, live (2026-12-05)

A `words-4.6` job on the branch's worker, with a test client in the phone's place. The worker
logged `starting (429), asking again in 30s`, then `wake-up HTTP 200 after 328733ms`. The second
`GET /health` stayed open for about 5 min: the gateway holds the request while the model starts,
and does not answer 429 again. `tutor.warmup` came every 5 s (`{"phase":"starting","elapsedS":N,"limitS":360}`),
then `{"phase":"ready","elapsedS":329}` together with `tutor.ready`. The tutor spoke 5.7 s after the kickoff.

Two changes came from this run. The wake-up limit is now 10 min (329 s used 91% of the old 6 min).
Each wake-up `GET` now has a timeout of at most 60 s and never longer than the time left, so the limit
is a hard cap; a request with no answer is sent again at once.

## 8. Fit check: LLM-B Qwen3.5 9B (FastAPI) (2026-12-03)

Source: `api/llm-b-qwen35-fastapi.json` in the same bucket. Not tested live (no key for this gateway).

Qwen3.5 9B, text only, on vLLM inside a custom FastAPI app. Context 16384 tokens. Same gateway rules
as LLM-A: `x-api-key`, scales to 0, `GET /health` (it waits up to 300 s; 503 while the model loads).
Routes:

- `POST /generate` — `{prompt, max_tokens ≤ 4096, temperature}` → `{text}`. **One user message, the
  whole answer at once, no streaming.**
- `POST /extract` — text + JSON schema → JSON (structured output, temperature 0).

| Need (§1.2) | LLM-A Gemma 4 12B | LLM-B Qwen3.5 9B |
|---|---|---|
| Chat messages (system, user, assistant, tool) | Yes (`/v1/chat/completions`) | **No**: one prompt string |
| Token streaming | Yes (SSE) | **No**: time to first word = time of the whole answer |
| Tools | Not enabled on the server (fixable by config) | **No**, and the route has no way to send them |
| Usage | Yes | No |
| Works with `OpenAiCompatLLM` | Yes | No: needs its own adapter that flattens the chat into one prompt |
| Context | 32768 | 16384 |

**Verdict: LLM-A Gemma 4 12B fits our LLM interface; LLM-B does not.** LLM-B has no chat format,
no streaming and no tools, so it cannot run a voice lesson without changes on the server: at
least a streamed OpenAI-compatible chat route. Its vLLM could serve that route directly. `/extract`
suits background jobs such as word enrichment, not the tutor.

## 9. Fit check: TTS-B Qwen3-TTS (voice clone) (2026-12-05)

Source: `api/tts-b-qwen3-tts.json`. Tested live with `TTS_B_API_KEY` from a Mac, temporary scripts
outside the repo (deleted).

Qwen3-TTS 1.7B Base on vLLM-Omni, on an NVIDIA L4 (Modal), behind the same gateway as LLM-A:
`x-api-key`, scales to 0, `GET /health` to wake, 429 while a container starts.

- `POST /v1/audio/speech`: an OpenAI-shaped body, plus `ref_audio` (a data URL of a 5–10 s WAV clip),
  `ref_text` (its exact words) and `language`. There are no fixed voices: every request clones
  `ref_audio` again. With `stream: true`, `response_format: "pcm"` and `stream_format: "audio"` the
  answer is raw 16-bit mono PCM at 24 kHz, as it is made.
- One request carries the whole text. There is no WebSocket and no way to stream text in.

Live numbers (warm, from the Mac):

| Measure | Result |
|---|---|
| Cold start (`GET /health` → 200) | 179 s |
| **First synthesis after `/health` 200** | **28.7 s** (later calls: ~1.2 s) |
| First audio, one sentence | 1.0–1.4 s (12 to 102 chars) |
| Speed (RTF, time / audio) | 0.85–0.94 alone; ~1.04 for the first of 2 requests at once |
| 2 requests at once | Both answer (batched): 6.9 s for both, against 9.6 s one after the other |
| `ref_audio` size | 253 KB (16 kHz) and 377 KB (24 kHz) give the same latency |
| Gateway round trip (`/health`, warm) | ~350 ms |

The cloned voice is clear: STT-A transcribed 12.6 s of its output word for word.

**Plugin: yes, as a custom `tts.TTS`.** The LiveKit OpenAI TTS plugin does not fit: it cannot send
`ref_audio`, `ref_text`, `stream_format` or the `x-api-key` header. The plugin we need:

- `TTS` with `capabilities.streaming: false`, 24 kHz mono; `synthesize(text)` returns a `ChunkedStream`
  that POSTs one sentence and pushes the PCM as frames as it arrives. The session wraps it in
  `tts.StreamAdapter` (sentence tokenizer), the same shape as `VoiceboxTTS` in `http` mode.
- **A limit of 2 requests at once.** The Node `StreamAdapter` starts a request for every sentence the
  moment the sentence arrives and plays them in order. One request ahead hides the 1.2 s start of the
  next sentence; 10 at once (a long chunk) would push every request below real time.
- The reference clip and its text in the profile (a file in the worker, read once). The profile key
  names the voice, as for Voicebox.
- The same wake-up as `OpenAiCompatLLM` (`GET /health`, 429/503, a hard limit), **plus one short
  synthesis after it**, because `/health` answers 200 before the model can synthesize quickly.
- A gateway URL, so it runs on the LiveKit Cloud worker as well as on the Mac.

**Needs on the model side** (filed 2026-12-05: [#2](https://github.com/koval-yurko/custom-models-inference/issues/2) warm-up, [#3](https://github.com/koval-yurko/custom-models-inference/issues/3) speed, [#5](https://github.com/koval-yurko/custom-models-inference/issues/5) voice id and text streaming):

1. **`/health` must warm the pipeline.** Today the first synthesis after a 200 takes 28.7 s. The
   server should run one synthesis before it answers 200. (We can work around it, see above.)
2. **Speed.** RTF 0.85–0.94 on an L4 leaves almost no margin: 2 requests at once already run slower
   than real time, and a short sentence leaves a gap of about 1 s before the next one. A faster GPU
   would make the voice safe.
3. Nice to have: a voice id (upload the reference once). It saves ~250–380 KB per sentence; it did
   not change latency in this test.
4. Nice to have: a WebSocket that takes text as it streams (like Voicebox `/tts/ws`). That removes
   the sentence-by-sentence start cost.

### 9.1 The plugin (2026-12-09)

Built as described above: `services/voice-worker/src/tts-b.ts` (`TtsBTTS`), TTS profile `tts-b-men-1`,
prompt version `words-4.7` (the chunked Claude lesson of `words-4.2`, Deepgram STT, Cloud worker).

- The voice "Men 1" is the first 8.2 s of the English sample of the Voicebox profile "Men 1"
  (`services/voice-worker/voices/men-1.wav`, 384 KB, 24 kHz). The worker reads it once per process.
- At most 2 requests at once (`Gate`). A sentence the learner talks over while it waits is never sent.
- `wake()` uses the same wake-up as `OpenAiCompatLLM`, now a shared helper (`packages/llm/src/wake.ts`),
  then one synthesis of "Hello.". The worker wakes the LLM and the TTS at the same time and holds
  `tutor.ready` until both are ready (§11). A failed warm-up ends the lesson with a sentence.
- Since 2026-12-08 the spec also has a WebSocket, `/v1/audio/speech/stream`, that takes text in parts
  (item 4 above). The plugin does not use it yet: after a cold start, Modal closed the socket during the
  first compile in 3 of 4 tests.

## 10. Fit check: STT-A Qwen3-ASR + speakers (2026-12-05)

Source: `api/stt-a-qwen3-asr-diar.json`. Tested live with `SST_A_API_KEY` (the name in `.env` has this
spelling), temporary scripts outside the repo (deleted).

Qwen3-ASR 1.7B, Qwen3-ForcedAligner 0.6B and pyannote speaker diarization, on an NVIDIA L4 (Modal),
image `0.2.8`, same gateway rules. Built for files and evaluation (uploads, versions, speakers,
WER/DER scores). The one route a voice agent can use:

- `POST /v1beta/interactions`: a Gemini Interactions body with **one whole audio clip** (base64 in
  `data`, up to 20 MB, or a bucket URI) and a `transcription_config` (`language_codes`, `mode`:
  `verbatim` or `smart`, optional diarization and word timestamps). The answer is the whole
  transcript (`output_text`). **No streaming, no interim results.** One request at a time per container.

Live numbers (warm, from the Mac, `verbatim`, `language_codes: ["en"]`, no diarization):

| Measure | Result |
|---|---|
| Cold start (`GET /health` → 200) | 191 s |
| First transcription after `/health` 200 | 8.3 s (later calls: below 2.4 s) |
| 1 word ("Yes.") | 0.71–0.86 s |
| 5.7 s clip | 1.6–1.7 s |
| 12.6 s clip | 2.3 s |
| With diarization and word timestamps | +0.3 to +1.9 s |
| 2 requests at once | Both answer; the second waits (1.6 s and 2.3 s) |
| Accuracy | Word for word on both test clips, with punctuation |

**Plugin: yes, as a custom `stt.STT` with `capabilities.streaming: false`.** The session already has a
VAD (its default Silero `InferenceVAD`), and for a non-streaming STT `voice.Agent` wraps it in
`stt.StreamAdapter`: the VAD cuts each utterance and the plugin's `_recognize(buffer)` sends it as one
16 kHz WAV. So the Node "no flush at end of speech" problem (§2.1) does not apply here. The plugin:

- `_recognize`: WAV-encode the frames, POST `/v1beta/interactions` (`verbatim`, no diarization, no
  timestamps; `language_codes` from the profile, or none for auto-detect), return one `FINAL_TRANSCRIPT`.
- The same wake-up as the LLM, plus one short transcription after it (the first call takes 8 s).
- A gateway URL, so it runs on LiveKit Cloud too. Voicebox STT runs only on the Mac (project memory).

What the learner feels: each turn waits for the VAD silence, then 0.7–2.4 s for the transcript,
before the LLM starts. Deepgram Flux and Voicebox STT give the text while the learner speaks, so the
LLM starts sooner and preemptive generation can work. With STT-A there are no interim results, so
the phone shows the learner's line only at the end of the turn.

**Needs on the model side** (filed 2026-12-05: [#4](https://github.com/koval-yurko/custom-models-inference/issues/4) streaming route, [#2](https://github.com/koval-yurko/custom-models-inference/issues/2) warm-up):

1. **For a real-time tutor: a streaming route.** A WebSocket that takes 16 kHz PCM and sends interim
   and final results, as Voicebox `/stt/ws` does (§2.2). Then `VoiceboxSTT` could connect with a new
   profile, with no new adapter code. Without it, STT-A works, but every turn is 0.7–2.4 s slower.
2. **`/health` must warm the models** (first call 8.3 s), as for TTS-B.
3. A light route or flag that does not load the aligner and diarization, if that lowers the fixed
   ~0.7 s per call. Our test cannot tell how much of it is the gateway (~350 ms) and how much is the model.

## 11. Cold start with our own STT, LLM and TTS together

Each model is its own container: a lesson on LLM-A, STT-A and TTS-B wakes 3 containers, 3–5 min each.
The worker must wake them **at the same time** and hold `tutor.ready` until all 3 answer (the
`tutor.warmup` attribute already shows the wait). Each container scales to 0 after about 5 min idle:
a lesson the learner pauses for more than 5 min starts cold again. Ask the model side for a longer
idle time during a lesson, or let the worker call `/health` every few minutes while a lesson is open.

## 12. Worker plugins for STT-A and STT-B (2026-12-08)

STT-B Whisper large-v3 turbo (`api/stt-b-whisper-turbo-fastapi.json`, same gateway rules) now has a
**streaming route**, `WS /v1/listen`, in the Deepgram form: 16 kHz PCM16 in; `Status ready`; `Results`
with a partial about every 1 s and a final after a pause, after `Finalize`, or after 12 s of speech;
`KeepAlive`, `CloseStream`; a `Reconnect` before the gateway closes the socket at 3600 s.

| Profile | Plugin | Shape |
|---|---|---|
| `custom-whisper-large-v3-turbo` (`STT_B_API_KEY`) | `ListenSTT`, `services/voice-worker/src/listen-stt.ts` | Streaming, interim text, server endpointing |
| `custom-qwen3-asr-1.7b` (`SST_A_API_KEY`) | `InteractionsSTT`, `services/voice-worker/src/interactions-stt.ts` | Batch (§10), wrapped by `stt.StreamAdapter` |

Decisions:

- **Not the Deepgram plugin.** `@livekit/agents-plugin-deepgram` takes a `baseUrl`, but it reads
  `metadata.request_id` from every `Results`, and STT-B sends no `metadata`: its stream would fail on the
  first transcript. STT-B also marks `speech_final` only after a `Finalize`. So `ListenSTT` is our own
  ~250-line plugin; it sends END_OF_SPEECH after each final, and the session VAD ends the turn.
- **STT-A retries inside `_recognize`.** `stt.StreamAdapter` logs a failed `recognize` and drops the
  learner's turn, so a 429/503 from a container that scaled to 0 mid-lesson is retried after
  `Retry-After` until the wake-up limit (10 min).
- **One wake-up helper for every own endpoint**, `packages/llm/src/wake.ts` (`Waker`): `GET /health` with
  a 60 s per-request timeout and a hard limit, an optional first call after it (STT-A: one 0.5 s
  transcription, the first after `/health` took 8.3 s), and an optional keep-alive. `agent.ts` waits for
  the LLM's and the STT's wake-ups **at the same time** (§11) before `tutor.ready`, with one `tutor.warmup`
  progress line.
- **Keep-alive only for STT-A**: `/health` every 4 min while the lesson is open, so a paused lesson does
  not find it cold. An open STT-B socket keeps its GPU busy for the whole lesson anyway.
- **`words-4.7`** (the chunked Claude lesson, TTS-B "Men 1", Cloud worker) now also listens through
  STT-B, so speech in and out both run on our own endpoints. Its options let the learner pick STT-A or Deepgram
  Flux instead, on the same lesson.

Live smoke (2026-12-09, from the Mac, a temporary script that fed a WAV to the STT profile, macOS `say`
voice, 20 ms frames at real-time speed; the script is not in the repository):

| Profile | Cold wake-up | "Yes." (0.5 s) | 5.6 s sentence |
|---|---|---|---|
| STT-B `custom-whisper-large-v3-turbo` | 43 s; socket ready ~2 s after connect | correct | word for word; partials every ~1.2 s, final ~2.1 s after the audio ends |
| STT-A `custom-qwen3-asr-1.7b` | 208 s (three 60 s `/health` timeouts, then 200), warm-up call 9.6 s | correct, 3.0 s | word for word, 3.0 s per call |

The first STT-B run lost the first 2 s of speech: audio that arrived before `Status ready` was dropped.
`ListenSTT` now holds it (up to 30 s) and sends it first. STT-A's first call after the cold start failed once
at the network level (`fetch failed`) and its retry succeeded.


## 13. TTS-B WebSocket against the HTTP plugin (2026-12-10)

Question: can `TtsBTTS` change to the WebSocket `/v1/audio/speech/stream` (§9.1 last item)? A temporary
script (not in the repository) fed the same tutor reply to each mode in parts of 12 characters every
60 ms (about 200 chars/s, like Claude), recorded when each audio byte arrived, and simulated playback.
"Stall" is the total silence after the first audio. Warm container, 3 runs per mode, median.

| Mode | First audio | Long reply (13 s audio): done at / stall | Short reply (2 sentences): stall |
|---|---|---|---|
| **HTTP, one POST per sentence, 2 at once (`TtsBTTS` today)** | 1.4 s | **9.3 s** / 0.86 s | 1.3 s |
| WS `split_granularity: sentence` | 1.5 s | 10.5 s / 1.2 s | 1.1 s |
| WS `split_granularity: clause` | 1.4 s | 10.9 s / 1.2 s | 0.6 s |
| WS `text_input_mode: commitment` | 1.4 s | 10.6 s / 1.2 s | 1.2 s |

- **Decision: keep HTTP.** The WebSocket does not bring the first audio earlier. It makes the requests of
  one socket one after another (`audio.start#n` comes after `audio.done#n-1`), while the HTTP plugin keeps
  2 in flight, so a long reply ends about 1 s later and the gaps are longer.
- `clause` halves the gap of a short reply, but the spec warns that the voice can change a little between
  parts, and long replies did not gain.
- The gaps of about 0.7 s between sentences come in every mode: they are the model's speed (issue #3),
  not the transport.
- Cold start: `/health` answered 200 after 200 s (three 60 s timeouts). The first WebSocket request after
  it survived the compile this time (1 of 1; 3 of 4 failed on 2026-12-08) and gave its first audio after
  32 s. One success does not show the close is fixed.

The worker's `TTS_B_API_KEY`, `STT_B_API_KEY` and `SST_A_API_KEY` are now registered in
`services/voice-worker/.env.example`, so `pnpm env:push --target worker` syncs them to LiveKit Cloud.

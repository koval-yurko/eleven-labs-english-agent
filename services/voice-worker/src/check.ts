/**
 * L2 — the Claude adapter's request builder, pure (docs/2026-09-11-livekit-claude-diy-provider.md
 * §4 L2). No network, no API key: every fixture here is a `ChatItem[]` built directly from
 * `@livekit/agents`' own classes, the same shapes the framework hands `ClaudeLLM.chat()` at runtime.
 * Run with `pnpm --filter voice-worker check`.
 */
import { createServer, type ServerResponse } from "node:http";
import process from "node:process";
import { initializeLogger, ChatMessage, FunctionCall, FunctionCallOutput, tts, type ChatItem } from "@livekit/agents";

import { CONTEXT_NOTE_PREFIX, applyCacheControl, buildAnthropicMessages, buildMessageParams, thinkingFor } from "@tutor/llm/claude-request";
import { DEFAULT_MODEL } from "@tutor/llm/claude-llm";
import { isSilent, tapSpeech, type SpeechOutcome } from "./speech-watch.ts";
import { TurnLedger, type LedgerLlmCall, type LedgerMessage } from "./turn-ledger.ts";
import { TURN_PLANS, turnHandlingFor } from "./turn-plans.ts";
import { LIVEKIT_AGENT_NAME, LIVEKIT_LOCAL_AGENT_NAME, livekitAgentName, type TurnRecord } from "@tutor/shared/tutor/livekit-wire";

import { WebSocketServer, WebSocket as WsClient } from "ws";
import { AutoContinue } from "./auto-continue.ts";
import { Pacer } from "./pacer.ts";
import { SocketPool } from "./qwen-socket-pool.ts";
import { QwenTTS } from "./qwen-tts.ts";
import { VoiceboxTTS } from "./voicebox-tts.ts";
import { VoiceboxSTT } from "./voicebox-stt.ts";
import { createSttFor, missingSttSecrets, resolveSttProfile, STT_PROFILES } from "./stt-profiles.ts";
import { AudioFrame } from "@livekit/rtc-node";
import { APIStatusError, stt } from "@livekit/agents";
import { MAX_PIECE_CHARS, MIN_PIECE_CHARS, breakAfter, segment } from "./speech-segments.ts";
import {
  createTtsFor,
  DEFAULT_VOICEBOX_PROFILE_ID,
  VOICEBOX_WOMAN_2_PROFILE_ID,
  VOICEBOX_VOICES,
  missingSecrets,
  resolveTtsProfile,
  TTS_B_URL,
  LOCAL_MAC_TTS_URL,
  TTS_PROFILES,
} from "./tts-profiles.ts";
import { TtsBTTS } from "./tts-b.ts";
import { sessionVoice } from "./overrides.ts";
import { OpenAiCompatLLM } from "@tutor/llm/openai-compat-llm";
import { LLM_PROFILES, resolveLlmProfile } from "@tutor/llm/llm-profiles";
import { lessonCompleteTool } from "./lesson-complete-tool.ts";
import { llm as lkllm } from "@livekit/agents";
import { z } from "zod";
import { splitOptions } from "./profile-options.ts";
import { InteractionsSTT, STT_A_KEEP_ALIVE_MS } from "./interactions-stt.ts";
import { ListenSTT, audioWindow, resultEvents, wallAt } from "./listen-stt.ts";
import { GATE_CAP_AFTER_SPEECH_MS, SPEECH_SLACK_MS, TurnGuard, hadSpeech } from "./turn-guard.ts";
import { LOCAL_MAC_STT_URL, STT_A_URL, STT_B_URL } from "./stt-profiles.ts";
import { Waker, wakerOf } from "@tutor/llm/wake";

const failures: string[] = [];
let checked = 0;

const eq = (label: string, actual: unknown, expected: unknown) => {
  checked += 1;
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    failures.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
};

const ok = (label: string, condition: boolean) => {
  checked += 1;
  if (!condition) failures.push(`${label}: condition failed`);
};

const INSTRUCTIONS_ID = "lk.agent_task.instructions";
const instructions = (text: string) => ChatMessage.create({ id: INSTRUCTIONS_ID, role: "system", content: text });
const user = (text: string) => ChatMessage.create({ role: "user", content: text });
const agent = (text: string) => ChatMessage.create({ role: "assistant", content: text });
const note = (text: string) => ChatMessage.create({ role: "system", content: text });
const call = (callId: string, name = "add_words_to_collection", args = "{}") =>
  FunctionCall.create({ callId, name, args });
const result = (callId: string, output = "ok") => FunctionCallOutput.create({ callId, output, isError: false });

function lastMessage(messages: ReturnType<typeof buildAnthropicMessages>["messages"]) {
  return messages[messages.length - 1];
}

// ── 1. Never ends on an assistant turn ──────────────────────────────────────────────────────────
{
  const cases: { label: string; items: ChatItem[] }[] = [
    { label: "empty context", items: [] },
    { label: "ends on plain assistant text", items: [instructions("sys"), user("hi"), agent("hello")] },
    { label: "ends on an unresolved tool_use", items: [instructions("sys"), user("save it"), call("c1")] },
    { label: "ends on a resolved tool_result (already user role)", items: [user("save it"), call("c1"), result("c1")] },
  ];
  for (const { label, items } of cases) {
    const { messages } = buildAnthropicMessages(items);
    ok(`never-ends-on-assistant: ${label}`, lastMessage(messages)?.role === "user");
  }
}

// ── 2. Never puts a user turn between tool_use and its tool_result ─────────────────────────────
{
  // The pause context arrives WHILE a tool call is in flight — the exact edge case #7217's second
  // trap is about, and the one scenario where a naive item-by-item mapping would fail this.
  const items: ChatItem[] = [
    instructions("sys"),
    user("save 'ubiquitous'"),
    call("c1"),
    note("The learner paused the lesson."), // arrives mid-call
    result("c1"),
  ];
  const { messages } = buildAnthropicMessages(items);
  const toolUseIdx = messages.findIndex(
    (m) => Array.isArray(m.content) && m.content.some((b) => "type" in b && b.type === "tool_use"),
  );
  const nextMsg = messages[toolUseIdx + 1];
  const nextIsToolResult =
    !!nextMsg &&
    Array.isArray(nextMsg.content) &&
    nextMsg.content.some((b) => "type" in b && b.type === "tool_result" && b.tool_use_id === "c1");
  ok("tool_use is immediately followed by its tool_result, not the deferred pause note", nextIsToolResult);
  // The deferred note must still show up somewhere, merged onto that same tool_result message —
  // dropping it silently would be worse than misplacing it.
  const noteText = JSON.stringify(nextMsg?.content);
  ok("the deferred note is not lost — it rides along on the tool_result message", noteText.includes(CONTEXT_NOTE_PREFIX));
}

// ── 3. An unresolved trailing tool_use gets a synthetic tool_result, never a text dummy ────────
{
  const items: ChatItem[] = [instructions("sys"), user("save it"), call("c1", "add_words_to_collection")];
  const { messages } = buildAnthropicMessages(items);
  const last = lastMessage(messages);
  ok(
    "the trailing unresolved tool_use is closed with a tool_result block, not plain text",
    Array.isArray(last?.content) &&
      last.content.length === 1 &&
      "type" in last.content[0]! &&
      last.content[0]!.type === "tool_result" &&
      "tool_use_id" in last.content[0]! &&
      last.content[0]!.tool_use_id === "c1",
  );
}

// ── 4. Context notes become user-role markers, never system — except the leading instructions ──
{
  const items: ChatItem[] = [instructions("You are a tutor."), user("hi"), note("The learner paused."), agent("ok")];
  const { system, messages } = buildAnthropicMessages(items);
  eq("only the leading instructions message becomes `system`", system, [{ type: "text", text: "You are a tutor." }]);
  const noteMessage = messages.find((m) => JSON.stringify(m.content).includes(CONTEXT_NOTE_PREFIX));
  ok("the mid-conversation note became a user-role marker", noteMessage?.role === "user");
  ok(
    "the marker carries the prefix so Claude can tell it apart from the learner's own words",
    JSON.stringify(noteMessage?.content).includes(CONTEXT_NOTE_PREFIX + "The learner paused."),
  );
}

// ── 5. No temperature; thinking.type === "disabled" ─────────────────────────────────────────────
{
  const parts = applyCacheControl(buildAnthropicMessages([instructions("sys"), user("hi")]));
  const params = buildMessageParams({ model: DEFAULT_MODEL, parts, tools: [], toolChoice: undefined });
  eq("thinking is off for Sonnet 5 (disabled)", thinkingFor("claude-sonnet-5"), { type: "disabled" });
  eq("thinking is off for Sonnet 5.5 (between_tools: it rejects disabled)", thinkingFor("claude-sonnet-5-5"), { type: "between_tools" });
  eq("buildMessageParams uses the model's spelling", params.thinking, thinkingFor(params.model));
  ok("no temperature is ever sent", !("temperature" in params));
}

// ── 6. Byte-identical tools+system prefix across turns (the cache invariant) ────────────────────
{
  const turnOne = buildAnthropicMessages([instructions("You are a tutor."), user("hi")]);
  const turnFive = buildAnthropicMessages([
    instructions("You are a tutor."),
    user("hi"),
    agent("hello"),
    user("let's continue"),
    agent("sure"),
    user("one more thing"),
  ]);
  eq("the system block is byte-identical no matter how long the history has grown", turnFive.system, turnOne.system);
  const paramsOne = buildMessageParams({ model: DEFAULT_MODEL, parts: turnOne, tools: [], toolChoice: undefined });
  const paramsFive = buildMessageParams({ model: DEFAULT_MODEL, parts: turnFive, tools: [], toolChoice: undefined });
  eq("an unset tools list stays byte-identical too", paramsFive.tools, paramsOne.tools);
}

// ── 7. cache_control lands on exactly the last system block and the last message's last block ──
{
  const raw = buildAnthropicMessages([instructions("sys"), user("hi"), agent("hello"), user("more")]);
  const cached = applyCacheControl(raw);
  ok("cache_control on the last (only) system block", cached.system?.[0]?.cache_control?.type === "ephemeral");
  const lastMsg = lastMessage(cached.messages);
  const lastBlock = Array.isArray(lastMsg?.content) ? lastMsg.content[lastMsg.content.length - 1] : undefined;
  ok(
    "cache_control on the last content block of the last message",
    !!lastBlock && "cache_control" in lastBlock && lastBlock.cache_control?.type === "ephemeral",
  );
  const earlierMsg = cached.messages[0];
  const earlierBlock = Array.isArray(earlierMsg?.content) ? earlierMsg.content[0] : undefined;
  ok(
    "no earlier message gets a breakpoint — only the growing edge does",
    !!earlierBlock && (!("cache_control" in earlierBlock) || !earlierBlock.cache_control),
  );
}

// ── 8. Consecutive same-role items merge into one message with several content blocks ───────────
{
  // Both calls resolved, so the trailing-unresolved fix (§3 above) stays out of the way and this
  // fixture tests only the merge.
  const items: ChatItem[] = [
    instructions("sys"),
    user("save two things"),
    call("c1"),
    call("c2"),
    result("c1"),
    result("c2"),
  ];
  const { messages } = buildAnthropicMessages(items);
  const toolUseMsg = messages.find(
    (m) => Array.isArray(m.content) && m.content.some((b) => "type" in b && b.type === "tool_use"),
  );
  ok(
    "two parallel tool_use blocks merge onto one assistant message, not two",
    toolUseMsg?.role === "assistant" && Array.isArray(toolUseMsg.content) && toolUseMsg.content.length === 2,
  );
  const toolResultMsg = messages.find(
    (m) => Array.isArray(m.content) && m.content.filter((b) => "type" in b && b.type === "tool_result").length === 2,
  );
  ok("their two tool_results likewise merge onto one user message, not two", !!toolResultMsg);
}

// ── Turn ledger (research doc §5.2) ─────────────────────────────────────────────────────────────
{
  const records: TurnRecord[] = [];
  const ledger = new TurnLedger({ model: DEFAULT_MODEL, startedAtMs: 1_000, onRecord: (r) => records.push(r) });
  const llmCall = (requestId: string, over: Partial<LedgerLlmCall> = {}): LedgerLlmCall => ({
    requestId,
    cancelled: false,
    ttftMs: 400,
    promptTokens: 6000,
    promptCachedTokens: 5500,
    cacheCreationTokens: 60,
    completionTokens: 40,
    ...over,
  });
  const msg = (role: LedgerMessage["role"], text: string, over: Partial<LedgerMessage> = {}): LedgerMessage => ({
    role,
    text,
    interrupted: false,
    createdAtMs: 3_500,
    metrics: {},
    ...over,
  });

  // A turn with one discarded preemptive attempt, a barge-in, and a tool call.
  ledger.message(msg("user", "I think the word is", { metrics: { endOfTurnDelay: 0.9, transcriptionDelay: 0.2 } }));
  ledger.llmCall(llmCall("r1", { cancelled: true, promptTokens: 5900, promptCachedTokens: 5500, cacheCreationTokens: 0, completionTokens: 3 }));
  ledger.message(msg("user", "fleeting."));
  ledger.completion("r2", "Yes, fleeting! Now say it in a sentence of your own.");
  ledger.llmCall(llmCall("r2"));
  ledger.toolsExecuted(["add_words_to_collection"]);
  ledger.message(msg("assistant", "Yes, fleeting! Now", { interrupted: true, metrics: { llmNodeTtft: 0.45, ttsNodeTtfb: 0.2, e2eLatency: 1.6 } }));

  const [r] = records;
  eq("ledger: one record per committed tutor message", records.length, 1);
  eq("ledger: consecutive learner messages join into one userText", r?.userText, "I think the word is fleeting.");
  eq("ledger: agentText is what Claude generated, agentHeardText what played", [r?.agentText, r?.agentHeardText], [
    "Yes, fleeting! Now say it in a sentence of your own.",
    "Yes, fleeting! Now",
  ]);
  eq("ledger: a cancelled request counts as a preemptive attempt", r?.preemptiveAttempts, 1);
  eq("ledger: tokens sum every billed request, discarded ones included", [r?.cacheReadTokens, r?.cacheWriteTokens, r?.outputTokens], [11000, 60, 43]);
  eq("ledger: inputTokens is the uncached remainder", r?.inputTokens, 5900 + 6000 - 11000 - 60);
  eq("ledger: learner-side latency comes from the user message, seconds → ms", [r?.endOfTurnDelayMs, r?.transcriptionDelayMs], [900, 200]);
  eq("ledger: tutor-side latency comes from the assistant message", [r?.llmTtftMs, r?.ttsTtfbMs, r?.e2eLatencyMs], [450, 200, 1600]);
  eq("ledger: atSecs is on the lesson clock", r?.atSecs, 2.5);
  eq("ledger: tool calls and the barge-in are recorded", [r?.toolCalls, r?.interrupted], [["add_words_to_collection"], true]);

  // The next turn starts clean: nothing from turn 0 leaks into it.
  ledger.falseInterruption(true);
  ledger.error("stt:APIConnectionError");
  ledger.message(msg("assistant", "Take your time."));
  const next = records[1];
  eq("ledger: seq increments", next?.seq, 1);
  eq("ledger: a turn with no LLM metrics yet has zero tokens and heard text as agentText", [next?.outputTokens, next?.agentText], [0, "Take your time."]);
  eq("ledger: state resets between turns", [next?.userText, next?.toolCalls, next?.preemptiveAttempts], ["", [], 0]);
  eq("ledger: errors and a resumed false interruption land on the turn they happened in", [next?.errors, next?.falseInterruptionResumed], [["stt:APIConnectionError"], true]);
  eq("ledger: a missing metric is -1, never a fake 0", next?.e2eLatencyMs, -1);

  // The turn that never closed (report d2a257ee): Claude answered, the voice returned nothing, so
  // no tutor message was ever committed.
  ledger.flush(9_000);
  eq("ledger: flush with nothing pending writes nothing", records.length, 2);
  ledger.message(msg("user", "Continue."));
  ledger.flush(9_000);
  eq("ledger: a learner line alone is not a turn", records.length, 2);
  ledger.completion("r3", "Let's start with fleeting.");
  ledger.llmCall(llmCall("r3"));
  ledger.error("tts:silent");
  ledger.flush(9_000);
  const unspoken = records[2];
  eq("ledger: flush records the turn that never closed", records.length, 3);
  eq("ledger: the unspoken turn keeps what was generated and says nothing was heard", [unspoken?.agentText, unspoken?.agentHeardText], ["Let's start with fleeting.", ""]);
  eq("ledger: the unspoken turn keeps its error, its tokens and the learner's words", [unspoken?.errors, unspoken?.outputTokens, unspoken?.userText], [["tts:silent"], 40, "Continue."]);
  ledger.flush(9_000);
  eq("ledger: flush is idempotent", records.length, 3);
  eq("ledger: a turn with no VAD or STT events has -1 speech timings", [unspoken?.speechStartSecs, unspoken?.speechMs, unspoken?.sttFinalMs], [-1, -1, -1]);

  // VAD + STT timeline: two speech segments with a pause, then a barge-in that starts the next turn.
  ledger.userSpeech(true, 10_000);
  ledger.transcript(false, 11_000);
  ledger.userSpeech(false, 12_000);
  ledger.userSpeech(true, 12_500);
  ledger.userSpeech(false, 13_000);
  ledger.transcript(true, 13_400);
  ledger.message(msg("user", "Fleeting means short."));
  ledger.userSpeech(true, 15_000); // barge-in while the tutor speaks
  ledger.message(msg("assistant", "Right, and", { interrupted: true }));
  const timed = records[3];
  eq("ledger: speech start is on the lesson clock", timed?.speechStartSecs, 9);
  eq("ledger: speech spans first start → last end; STT from the first start", [timed?.speechMs, timed?.sttFirstTextMs, timed?.sttFinalMs], [3000, 1000, 3400]);
  ledger.userSpeech(false, 16_000);
  ledger.transcript(true, 16_300);
  ledger.message(msg("assistant", "Go on."));
  const barged = records[4];
  eq("ledger: a barge-in's speech start carries into the next turn", [barged?.speechStartSecs, barged?.speechMs, barged?.sttFinalMs], [14, 1000, 1300]);
}

// ── Silent speech (docs/2026-10-02-livekit-silent-tts-on-spent-quota.md) ────────────────────────
{
  async function* from<T>(items: T[]): AsyncIterable<T> {
    for (const item of items) yield item;
  }
  const run = async (text: string[], frames: number[], stopAfter?: number): Promise<SpeechOutcome | null> => {
    let outcome: SpeechOutcome | null = null;
    const tap = tapSpeech((o) => (outcome = o));
    // The TTS node reads all of the text and then yields its frames, as the real one does.
    const audio = tap.audio(
      (async function* () {
        for await (const chunk of tap.text(from(text))) void chunk;
        yield* from(frames);
      })(),
    );
    let seen = 0;
    for await (const frame of audio) {
      void frame;
      seen += 1;
      if (stopAfter !== undefined && seen >= stopAfter) break;
    }
    return outcome;
  };

  const spoken = await run(["Hello ", "there."], [1, 2, 3]);
  eq("speech: text and frames are counted", spoken, { speakableChars: 10, frames: 3 });
  ok("speech: a reply with audio is not silent", spoken !== null && !isSilent(spoken));
  const mute = await run(["Hello there."], []);
  ok("speech: text in and no audio out is silent", mute !== null && isSilent(mute));
  const dots = await run(["… — !"], []);
  ok("speech: punctuation alone producing no audio is not a failure", dots !== null && !isSilent(dots));
  eq("speech: a cancelled synthesis is never judged", await run(["Hello there."], [1, 2, 3], 1), null);
}

// ── Turn-taking presets (research doc §2 Q4) ───────────────────────────────────────────────────
{
  const plans = [TURN_PLANS.eager, TURN_PLANS.normal, TURN_PLANS.patient];
  ok(
    "turn plans: each step from eager to patient waits longer and needs more to interrupt",
    plans.every(
      (p, i) =>
        i === 0 ||
        (p.endpointing.minDelay > plans[i - 1]!.endpointing.minDelay &&
          p.endpointing.maxDelay > plans[i - 1]!.endpointing.maxDelay &&
          p.interruption.minDuration > plans[i - 1]!.interruption.minDuration),
    ),
  );
  ok("turn plans: minDelay < maxDelay in every plan", plans.every((p) => p.endpointing.minDelay < p.endpointing.maxDelay));
  ok("turn plans: values are milliseconds, not the doc's seconds", plans.every((p) => p.endpointing.minDelay >= 100));
  eq("turn plans: a lesson that names no plan is patient", turnHandlingFor(undefined), TURN_PLANS.patient);
  eq("turn plans: patient waits at most 2.5 s for an unfinished-sounding turn (RM_Sd9LDK77XLzT)", TURN_PLANS.patient.endpointing, { minDelay: 800, maxDelay: 2500 });
  const slow = turnHandlingFor("patient", 2100).interruption!;
  eq("turn plans: a slow STT pauses the voice on the VAD alone", [slow.minWords, slow.minDuration], [0, 500]);
  ok("turn plans: a slow STT's final lands before a paused voice resumes", (slow.falseInterruptionTimeout ?? 0) > 2100);
  eq("turn plans: a slow STT keeps the plan's endpointing", turnHandlingFor("patient", 2100).endpointing, TURN_PLANS.patient.endpointing);
  ok("turn plans: STT-A and STT-B are slow, Deepgram is not", [
    STT_PROFILES["custom-qwen3-asr-1.7b"]!.finalLagMs, STT_PROFILES["custom-whisper-large-v3-turbo"]!.finalLagMs,
  ].every((v) => v !== undefined) && STT_PROFILES.deepgram!.finalLagMs === undefined);
}

// Segmenter: streaming text becomes sentence-sized pieces, none above the cap, nothing lost.
{
  const text = "Hello there, welcome back to the lesson. Today we have five items about law and rules. Let's start with legal bills, which means the money you owe for lawyers.";
  const mid = segment(text, false);
  ok("segments: a sentence shorter than the minimum waits for more text", segment("Hi there. ", false).pieces.length === 0);
  ok("segments: pieces close at a sentence end past the minimum", mid.pieces.every((p) => p.length >= MIN_PIECE_CHARS && /[.!?]\s$/.test(p)));
  eq("segments: nothing is lost across a final flush", segment(text, true).pieces.join(""), text);
  const run = "word ".repeat(200);
  const long = segment(run, true);
  ok("segments: a run with no sentence end is still cut under the cap", long.pieces.length > 1 && long.pieces.every((p) => p.length <= MAX_PIECE_CHARS));
  eq("segments: a long run loses nothing", long.pieces.join(""), run);
  const reply = "Hello there. Now the family.\n\nThe noun is amendment, and that is, in short, it.";
  const first = breakAfter(reply, 0, "Hello there.");
  eq("breaks: an end of sentence earns a sentence pause", first.kind, "sentence");
  const second = breakAfter(reply, first.next, "Now the family.");
  eq("breaks: a newline after the segment is a paragraph", second.kind, "paragraph");
  eq("breaks: a clause cut in a long sentence earns no pause", breakAfter(reply, second.next, "The noun is amendment,").kind, "none");
  eq("breaks: text the server changed is no pause, and the cursor stays", breakAfter(reply, 5, "Not in the reply."), { kind: "none", next: 5 });
  eq("breaks: the last segment of a reply with no whitespace yet", breakAfter("Done.", 0, "Done.").kind, "sentence");
  eq("breaks: a repeated sentence is found after the cursor", breakAfter("Yes. No.\nYes. ", 9, "Yes.").kind, "sentence");
  eq("segments: Cyrillic sentences split too", segment("Это первое предложение, довольно длинное для теста. А это второе предложение, тоже длинное. ", false).pieces.length >= 1, true);
}

// Socket pool, against a local server: warm sockets are handed out once, expire, renew, and a server
// that hangs up on a parked socket is noticed.
{
  const server = new WebSocketServer({ port: 0 });
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as { port: number }).port;
  const serverSide: WsClient[] = [];
  server.on("connection", (ws) => serverSide.push(ws as unknown as WsClient));
  let opened = 0;
  const open = () =>
    new Promise<WsClient>((resolve, reject) => {
      opened += 1;
      const ws = new WsClient(`ws://127.0.0.1:${port}`);
      ws.on("error", () => undefined);
      ws.once("open", () => resolve(ws));
      ws.once("error", reject);
    });
  const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const pool = new SocketPool(open, 80);
  pool.warm();
  pool.warm(); // a second call while one is opening must not open another
  const first = await pool.take();
  eq("pool: a warm-up under way is awaited and handed out as reused", first.reused, true);
  eq("pool: taking a socket starts the replacement at once (2 opened)", opened, 2);
  const second = await pool.take();
  eq("pool: the replacement is ready for an overlapping reply", second.reused, true);
  await settle(20);
  const alone = new SocketPool(open, 5000);
  const fresh = await alone.take();
  eq("pool: with nothing parked a fresh socket is opened", fresh.reused, false);
  alone.give(fresh.ws);
  alone.closeAll();
  pool.give(first.ws);
  pool.give(second.ws);
  await settle(20);
  ok("pool: returned sockets are parked, at most two", pool.idleCount >= 1 && pool.idleCount <= 2);
  const again = await pool.take();
  ok("pool: a returned socket comes back reused", again.reused && (again.ws === first.ws || again.ws === second.ws));
  await settle(250);
  ok("pool: idle sockets are retired and renewed, never piling up", pool.idleCount <= 2 && opened >= 4);
  for (const s of serverSide) s.close();
  await settle(60);
  eq("pool: parked sockets the server closed are forgotten", pool.idleCount, 0);
  pool.closeAll();
  const before = opened;
  pool.warm();
  await settle(30);
  eq("pool: a closed pool opens nothing", opened, before);
  server.close();
}

// Auto-continue. Two moves — queue the next chunk behind the one playing (prefetch), or ask for it a
// beat after one ends (fallback) — and the many reasons not to make either.
{
  const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
  interface Fake { interrupted: boolean; interrupt(): void }
  const mk = (): Fake => ({ interrupted: false, interrupt() { this.interrupted = true; } });
  let busy = false;
  let learnerTalking = false;
  const fired: Array<string | undefined> = [];
  const afterAnswers: boolean[] = [];
  const replies: Fake[] = [];
  const make = (over: Partial<ConstructorParameters<typeof AutoContinue>[0]> = {}) =>
    new AutoContinue({
      delayMs: 20, resumeDelayMs: 40, answerDelayMs: 80, maxRun: 60,
      fire: (previous, afterAnswer) => { fired.push(previous); afterAnswers.push(afterAnswer); const r = mk(); replies.push(r); return r; },
      canFire: () => !busy,
      canPrefetch: () => !learnerTalking,
      ...over,
    });
  const reset = () => { fired.length = 0; afterAnswers.length = 0; replies.length = 0; busy = false; learnerTalking = false; };

  // — prefetch —
  reset();
  let ac = make();
  ac.turnWritten("chunk one", 0);
  eq("prefetch: a turn's text being written queues the next chunk behind it, handing over that text", fired, ["chunk one"]);
  ac.turnWritten("chunk two", 0);
  eq("prefetch: only one chunk is ever queued ahead", fired.length, 1);
  ac.speechEnded(true, undefined); // the kickoff reply ends: our first chunk is now what plays
  eq("prefetch: when the playing reply ends, the next one is queued behind the new current", fired, ["chunk one", "chunk two"]);
  ac.speechEnded(true, replies[0]);
  eq("prefetch: ...and a finished queued reply promotes the next, which queues another", fired.length, 2);
  await settle(60);
  eq("prefetch: nothing falls back to the timer while a chunk is queued", fired.length, 2);
  ac.dispose();

  reset();
  ac = make();
  ac.turnWritten("a", 0);
  ac.learnerSpoke();
  eq("prefetch: the learner speaking interrupts the queued chunk", replies[0]!.interrupted, true);
  ac.turnWritten("b", 0);
  eq("prefetch: ...and the run restarts", fired.length, 2);
  ac.cancelled();
  eq("prefetch: a turn the phone cancelled drops the queued chunk too", replies[1]!.interrupted, true);
  ac.turnWritten("c", 0);
  ac.speechStarted();
  eq("prefetch: a reply of someone else's beginning drops it", replies[2]!.interrupted, true);
  reset();
  ac.turnWritten("t", 1);
  eq("prefetch: a turn that ended in a tool call is not prefetched past", fired.length, 0);
  learnerTalking = true;
  ac.turnWritten("t", 0);
  eq("prefetch: not while the learner is speaking", fired.length, 0);
  learnerTalking = false;
  ac.hold();
  ac.turnWritten("t", 0);
  eq("prefetch: not while held", fired.length, 0);
  ac.release();
  ac.dispose();

  reset();
  ac = make();
  ac.turnWritten("a", 0);
  ac.complete();
  eq("prefetch: lesson_complete drops the queued chunk", replies[0]!.interrupted, true);
  ac.turnWritten("b", 0);
  eq("prefetch: ...and nothing more is queued", fired.length, 1);
  ac.dispose();

  // At lesson end the session refuses generateReply() with a throw; from the fallback timer that
  // killed the worker before LiveKit uploaded the session report (2026-12-26, 9 lessons without audio).
  reset();
  {
    const logs: string[] = [];
    let attempts = 0;
    const thrower = make({
      fire: () => { attempts += 1; throw new Error("AgentSession is closing, cannot use generateReply()"); },
      log: (m) => logs.push(m),
    });
    thrower.speechEnded(true, undefined); // schedules the fallback timer
    await settle(60);
    eq("fallback: a fire() that throws inside the timer is caught, not left to crash the worker", attempts, 1);
    eq("fallback: ...and is logged", logs.some((m) => m.includes("AgentSession is closing")), true);
    eq("fallback: ...and leaves the controller usable (not stuck in creating)", thrower.creating, false);
    thrower.dispose();
  }

  // An answer to the learner (2026-12-26, RM_tvZWMbDTTjHz): "give me the list" → the list → the next
  // chunk, prefetched behind the answer, started at once and the learner had no time to react.
  reset();
  ac = make();
  ac.turnWritten("chunk one", 0); // a chunk is playing, the next one queued behind it
  ac.learnerSpoke();
  ac.speechStarted(true); // LiveKit's reply to the learner
  ac.turnWritten("here is the list", 0);
  eq("answer: nothing is queued behind an answer to the learner", fired.length, 1);
  ac.speechStarted(undefined); // its tool follow-up
  ac.turnWritten("and one more thing", 0);
  eq("answer: ...nor behind its tool follow-up", fired.length, 1);
  ac.speechEnded(true, undefined); // the answer played to its end
  await settle(40);
  eq("answer: the lesson does not resume at the fallback beat", fired.length, 1);
  await settle(80);
  eq("answer: after the learner's silence the tutor is asked to go back to the lesson", afterAnswers, [false, true]);
  ac.speechEnded(true, replies[1]); // that chunk ends: the lesson runs on as usual
  await settle(40);
  eq("answer: ...and the chunk after it is an ordinary continue", afterAnswers, [false, true, false]);
  ac.dispose();

  reset();
  ac = make();
  ac.speechStarted(true);
  ac.speechEnded(true, undefined);
  await settle(40);
  ac.learnerSpoke(); // a follow-up question inside the wait
  await settle(80);
  eq("answer: a learner who speaks inside the wait gets no continue", fired.length, 0);
  ac.speechStarted(false); // the phone's resume message: not an answer
  ac.speechEnded(true, undefined);
  await settle(40);
  eq("answer: a reply that is not an answer keeps the short fallback beat", afterAnswers, [false]);
  ac.dispose();

  // lesson_complete is called from INSIDE the reply that is speaking the goodbye: it must not be cut.
  reset();
  ac = make();
  ac.turnWritten("a", 0);
  ac.speechEnded(true, undefined); // the reply before ends: chunk a is what plays now
  ac.turnWritten("b", 0); // queued behind it
  ac.complete();
  eq("prefetch: lesson_complete spares the reply that is speaking the goodbye", replies[0]!.interrupted, false);
  eq("prefetch: ...and drops the one queued behind it", replies[1]!.interrupted, true);
  ac.dispose();

  reset();
  const capped = make({ maxRun: 2 });
  capped.turnWritten("1", 0);
  capped.speechEnded(true, replies[0]);
  capped.turnWritten("2", 0);
  capped.speechEnded(true, replies[1]);
  capped.turnWritten("3", 0);
  eq("prefetch: stops after maxRun chunks in a row", fired.length, 2);
  capped.learnerSpoke();
  capped.turnWritten("4", 0);
  eq("prefetch: the learner speaking resets the run", fired.length, 3);
  capped.dispose();

  reset();
  const noPre = make({ prefetch: false });
  noPre.turnWritten("x", 0);
  eq("prefetch: switched off, a written turn queues nothing", fired.length, 0);
  noPre.dispose();

  // — fallback: the beat after a chunk ends, when nothing was queued —
  reset();
  ac = make({ prefetch: false });
  ac.speechEnded(true);
  await settle(60);
  eq("fallback: a chunk that ended on its own is followed by one request", fired.length, 1);
  ac.speechEnded(false);
  await settle(60);
  eq("fallback: a chunk that was cut is not", fired.length, 1);
  ac.speechEnded(true);
  ac.learnerSpoke();
  await settle(60);
  eq("fallback: the learner speaking inside the beat cancels it", fired.length, 1);
  ac.speechEnded(true);
  ac.speechStarted();
  await settle(60);
  eq("fallback: a reply starting inside the beat cancels it", fired.length, 1);
  busy = true;
  ac.speechEnded(true);
  await settle(60);
  eq("fallback: a busy session is left alone when the beat lands", fired.length, 1);
  busy = false;
  ac.hold();
  ac.speechEnded(true);
  await settle(60);
  eq("fallback: nothing is asked for while the lesson is held", fired.length, 1);
  ac.release();
  await settle(25);
  eq("fallback: a release waits longer than a normal beat, so the phone's own resume wins", fired.length, 1);
  await settle(40);
  eq("fallback: ...and then carries on", fired.length, 2);
  ac.complete();
  ac.speechEnded(true);
  await settle(60);
  eq("fallback: after lesson_complete nothing more is asked for", fired.length, 2);
  ac.dispose();
}

// Pacer: synthesis stays a bounded distance ahead of playback, in order, and an aborted chunk leaves.
{
  const never = new AbortController().signal;
  const pacer = new Pacer(100);
  const t0 = Date.now();
  const waits = await Promise.all([pacer.admit(never, 0.06), pacer.admit(never, 0.06), pacer.admit(never, 0.06), pacer.admit(never, 0.06)]);
  ok("pacer: the first two chunks are admitted at once", waits[0]! < 15 && waits[1]! < 15);
  ok("pacer: later chunks wait for playback to catch up", waits[3]! >= 15);
  ok("pacer: waiting is bounded by the audio queued, not unbounded", Date.now() - t0 < 400);
  const slow = new Pacer(10);
  await slow.admit(never, 5); // five seconds queued, 10 ms allowed
  const gone = new AbortController();
  const pending = slow.admit(gone.signal, 1);
  setTimeout(() => gone.abort(), 20);
  eq("pacer: an aborted waiter leaves the line with -1", await pending, -1);
  slow.reset();
  ok("pacer: after a reset the next chunk is admitted immediately", (await slow.admit(never, 1)) < 15);
  const settled = new Pacer(10);
  await settled.admit(never, 5);
  settled.settle(5, 0);
  ok("pacer: a failed chunk gives its estimate back", settled.aheadMs < 50);
}

// Worker routing: a version with worker "local" goes to the Mac worker; everything else to the Cloud agent.
eq("routing: no worker named means the Cloud agent", livekitAgentName(undefined), LIVEKIT_AGENT_NAME);
eq("routing: worker cloud is the Cloud agent", livekitAgentName("cloud"), "tutor");
eq("routing: worker local is the Mac agent", livekitAgentName("local"), LIVEKIT_LOCAL_AGENT_NAME);

// TTS profiles: a version names one; an unknown name falls back; a missing key is named, not silent.
{
  const saved = { ...process.env };
  try {
    initializeLogger({ pretty: false, level: "error" });
    eq("tts: no profile named means Deepgram", resolveTtsProfile(undefined).id, "deepgram");
    eq("tts: an unknown profile falls back, flagged", [resolveTtsProfile("nope").id, resolveTtsProfile("nope").fellBack], ["deepgram", true]);
    eq("tts: a known profile is not a fallback", [resolveTtsProfile("qwen").id, resolveTtsProfile("qwen").fellBack], ["qwen", false]);
    eq("tts: voicebox needs no secret (a local worker reaches the local app)", missingSecrets(TTS_PROFILES.voicebox!), []);
    for (const name of ["DEEPGRAM_API_KEY", "DASHSCOPE_API_KEY", "QWEN_WORKSPACE_ID"]) delete process.env[name];
    delete process.env.TTS_B_API_KEY;
    eq("tts: tts-b-men-1 needs TTS_B_API_KEY", missingSecrets(TTS_PROFILES["tts-b-men-1"]!), ["TTS_B_API_KEY"]);
    delete process.env.LOCAL_API_KEY;
    eq("tts: local-mac-tts-b needs LOCAL_API_KEY", missingSecrets(TTS_PROFILES["local-mac-tts-b"]!), ["LOCAL_API_KEY"]);
    eq("tts: qwen without keys names both", missingSecrets(TTS_PROFILES.qwen!), ["DASHSCOPE_API_KEY", "QWEN_WORKSPACE_ID"]);
    let message = "";
    try {
      createTtsFor("qwen");
    } catch (error) {
      message = (error as Error).message;
    }
    ok("tts: a profile without its key refuses to build, naming the variable", message.includes("DASHSCOPE_API_KEY"));
    Object.assign(process.env, {
      DEEPGRAM_API_KEY: "offline",
      DASHSCOPE_API_KEY: "offline",
      QWEN_WORKSPACE_ID: "ws-offline",
      TTS_B_API_KEY: "offline",
      LOCAL_API_KEY: "local-offline",
    });
    for (const id of Object.keys(TTS_PROFILES)) ok(`tts: ${id} builds on its keys`, Boolean(createTtsFor(id)));
    ok("tts: voicebox streams text in over /tts/ws", createTtsFor("voicebox").capabilities.streaming);
    Object.assign(process.env, { VOICEBOX_TTS_URL: "https://tts.example", VOICEBOX_API_KEY: "tunnel-key" });
    const cloudVb = createTtsFor("voicebox") as VoiceboxTTS;
    const localVb = createTtsFor("voicebox-local") as VoiceboxTTS;
    eq("tts: voicebox follows VOICEBOX_TTS_URL and its key (the Cloud worker's tunnel)", [cloudVb.opts.url, cloudVb.opts.apiKey], ["https://tts.example", "tunnel-key"]);
    eq("tts: voicebox-local ignores the tunnel and its key, and reaches this Mac", [localVb.opts.url, localVb.opts.apiKey], ["http://127.0.0.1:17494", undefined]);
    eq("tts: voicebox and voicebox-local both speak as Men 1", [cloudVb.opts.profileId, localVb.opts.profileId], ["6536ab39-8909-4528-8327-27d61a390e45", DEFAULT_VOICEBOX_PROFILE_ID]);
    process.env.VOICEBOX_LOCAL_TTS_URL = "http://127.0.0.1:18000/";
    eq("tts: voicebox-local takes VOICEBOX_LOCAL_TTS_URL", (createTtsFor("voicebox-local") as VoiceboxTTS).opts.url, "http://127.0.0.1:18000");
    process.env.VOICEBOX_PROFILE_ID = "some-other-voice";
    const woman2 = createTtsFor("voicebox-local-woman-2") as VoiceboxTTS;
    eq(
      "tts: voicebox-local-woman-2 speaks as Woman 2 on this Mac, whatever VOICEBOX_PROFILE_ID says",
      [woman2.opts.profileId, woman2.opts.url, woman2.opts.apiKey],
      [VOICEBOX_WOMAN_2_PROFILE_ID, "http://127.0.0.1:18000", undefined],
    );
    // A learner's customization (words-4.5): the voice and the model size replace the profile's own,
    // so the warmup and every socket ask Voicebox for the chosen ones.
    const chosen = createTtsFor("voicebox-local-woman-2", { voice: "men-1", model: "0.6B" }) as VoiceboxTTS;
    eq("tts: overrides set the Voicebox voice and model size", [chosen.opts.profileId, chosen.opts.modelSize], [DEFAULT_VOICEBOX_PROFILE_ID, "0.6B"]);
    eq("tts: Deepgram reads no option, and says which it ignores", splitOptions(TTS_PROFILES.deepgram!.accepts, { voice: "x" }).ignored, ["voice"]);
    eq("tts: Voicebox reads voice and model, ignores a key it does not know", splitOptions(TTS_PROFILES["voicebox-local"]!.accepts, { voice: "x", model: "0.6B", region: "eu" }), { accepted: { voice: "x", model: "0.6B" }, ignored: ["region"] });
    eq("tts: an option of the wrong type falls back to the profile's own", (createTtsFor("voicebox-local-woman-2", { voice: 3 }) as VoiceboxTTS).opts.profileId, VOICEBOX_WOMAN_2_PROFILE_ID);
    eq("tts: an unknown voice name keeps the profile's own voice", (createTtsFor("voicebox-local-woman-2", { voice: "nobody" }) as VoiceboxTTS).opts.profileId, VOICEBOX_WOMAN_2_PROFILE_ID);
    const ttsB = createTtsFor("tts-b-men-1") as TtsBTTS;
    eq("tts: tts-b-men-1 is TTS-B on the gateway, one request per sentence", [ttsB.opts.baseUrl, ttsB.capabilities.streaming], [TTS_B_URL, false]);
    // A 24 kHz mono 16-bit WAV of 5–10 s: "RIFF" header, 44 bytes of header, 48,000 bytes per second.
    const clip = Buffer.from(ttsB.opts.refAudio.slice("data:audio/wav;base64,".length), "base64");
    const clipS = (clip.length - 44) / 48_000;
    ok("tts: tts-b-men-1 sends its reference clip as a WAV data URL of 5–10 s", clip.subarray(0, 4).toString() === "RIFF" && clipS >= 5 && clipS <= 10);
    const localTts = createTtsFor("local-mac-tts-b") as TtsBTTS;
    eq("tts: local-mac-tts-b is TTS-B on the Mac with LOCAL_API_KEY and the same voice", [localTts.opts.baseUrl, localTts.opts.apiKey, localTts.opts.refAudio === ttsB.opts.refAudio], [LOCAL_MAC_TTS_URL, "local-offline", true]);
    ok("tts: the reference clip is read once", (createTtsFor("tts-b-men-1") as TtsBTTS).opts.refAudio === ttsB.opts.refAudio);
    eq("tts: the voice the version declares by default is the profile's own", VOICEBOX_VOICES["woman-2"]!.profileId, VOICEBOX_WOMAN_2_PROFILE_ID);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

// Qwen: a task the server finishes before `finish-task` is not the end of the reply (lessons 38c7d389,
// 6538b35c, 8141c92a, f10644a5). Against a local server that ends the first task after one piece, every
// piece must still go out, on a second task, and the worker must hear about it.
{
  const server = new WebSocketServer({ port: 0 });
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as { port: number }).port;
  const received: string[] = [];
  let tasks = 0;
  server.on("connection", (ws) => {
    let piecesThisTask = 0;
    let earlyTask = false;
    ws.on("message", (data) => {
      const { header, payload } = JSON.parse(data.toString()) as {
        header: { action: string; task_id: string };
        payload: { input?: { text?: string } };
      };
      const reply = (event: string) => ws.send(JSON.stringify({ header: { event, task_id: header.task_id } }));
      if (header.action === "run-task") {
        tasks += 1;
        piecesThisTask = 0;
        earlyTask = tasks === 1;
        reply("task-started");
      } else if (header.action === "continue-task") {
        received.push(payload.input?.text ?? "");
        piecesThisTask += 1;
        ws.send(Buffer.alloc(4800)); // 0.1 s of silence
        if (earlyTask && piecesThisTask === 1) reply("task-finished");
      } else if (header.action === "finish-task") {
        reply("task-finished");
      }
    });
  });

  const qwen = new QwenTTS({
    apiKey: "offline",
    workspaceId: "offline",
    region: "offline",
    model: "offline",
    voice: "offline",
    language: "English",
    url: `ws://127.0.0.1:${port}`,
  });
  const anomalies: string[] = [];
  qwen.onAnomaly = (code) => anomalies.push(code);
  const sentences = [
    "Accompaniment is something that goes along with the main thing and completes it. ",
    "Intervene means to step into a situation on purpose, usually to change what happens. ",
    "Depleted describes something that has been used up until very little of it is left. ",
  ];
  const text = sentences.join("");
  const stream = qwen.stream();
  // Sentence by sentence, the way Claude writes, so the server's early finish lands mid-reply.
  void (async () => {
    for (const sentence of sentences) {
      stream.pushText(sentence);
      await new Promise((r) => setTimeout(r, 50));
    }
    stream.endInput();
  })();
  let frames = 0;
  let ended = false;
  const drain = (async () => {
    for await (const audio of stream) {
      if (audio === tts.SynthesizeStream.END_OF_STREAM) {
        ended = true;
        break;
      }
      frames += 1;
    }
  })();
  await Promise.race([drain, new Promise((r) => setTimeout(r, 5000))]);
  ok("qwen: a reply the server finished early still reaches the end of its stream", ended);
  eq("qwen: every piece goes out, none lost to the early finish", received.join(""), text);
  eq("qwen: the rest went out on a second task", tasks, 2);
  eq("qwen: the worker is told, so the ledger records it", anomalies, ["tts:early-finish"]);
  ok("qwen: audio from both tasks is played", frames > 0);
  await qwen.close();
  server.close();
}

// Voicebox over http (phase 1): one sentence is one POST /tts/stream; its raw PCM body becomes frames, the last marked
// final. At most 2 requests are open at once, and a sentence aborted while it waits never reaches the
// server (an aborted request still costs the real server GPU time). A 404 fails without a retry.
{
  type Held = { body: { profile_id?: string; text?: string; format?: string }; res: ServerResponse };
  const requests: Held[] = [];
  let arrived: (() => void) | null = null;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      const body = JSON.parse(raw) as Held["body"];
      if (body.text === "missing profile") {
        res.writeHead(404, { "content-type": "application/json" }).end('{"detail":"Profile not found"}');
        return;
      }
      requests.push({ body, res });
      arrived?.();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const nextRequest = () => new Promise<void>((r) => (arrived = r));
  const answer = (held: Held, seconds: number) => {
    held.res.writeHead(200, { "content-type": "audio/pcm", "x-sample-rate": "24000", "x-channels": "1", "x-first-chunk-ms": "7" });
    // Odd split points: a sample may straddle two chunks.
    const pcm = Buffer.alloc(Math.round(seconds * 24000) * 2, 1);
    held.res.write(pcm.subarray(0, 1001));
    held.res.end(pcm.subarray(1001));
  };
  const drain = async (stream: tts.ChunkedStream) => {
    const frames: { samples: number; final: boolean }[] = [];
    for await (const audio of stream) frames.push({ samples: audio.frame.samplesPerChannel, final: audio.final });
    return frames;
  };

  const vb = new VoiceboxTTS({ url: `http://127.0.0.1:${port}/`, profileId: "p-1", language: "en", modelSize: "1.7B", intervalMs: 320, transport: "http" });
  vb.on("error", () => undefined); // a failed stream also emits on the TTS; with no listener that would throw
  const gone = new AbortController();
  let r1 = nextRequest();
  const first = drain(vb.synthesize("First sentence. "));
  await r1;
  r1 = nextRequest();
  const second = drain(vb.synthesize("Second sentence. "));
  await r1;
  const third = drain(vb.synthesize("Third sentence. ", undefined, gone.signal));
  await new Promise((r) => setTimeout(r, 50));
  eq("voicebox: only 2 requests are open at once", requests.length, 2);
  gone.abort();
  eq("voicebox: a sentence aborted in line yields nothing", await third, []);
  answer(requests[0]!, 0.5);
  const firstFrames = await first;
  eq("voicebox: the request names the profile and the sentence", [requests[0]!.body.profile_id, requests[0]!.body.text, requests[0]!.body.format], ["p-1", "First sentence. ", "pcm"]);
  eq("voicebox: every sample of the PCM body is played", firstFrames.reduce((n, f) => n + f.samples, 0), 12000);
  eq("voicebox: only the last frame is final", firstFrames.map((f) => f.final).lastIndexOf(false), firstFrames.length - 2);
  ok("voicebox: the last frame is final", firstFrames.at(-1)?.final === true);
  answer(requests[1]!, 0.1);
  await second;
  await new Promise((r) => setTimeout(r, 50));
  eq("voicebox: the aborted sentence never reached the server", requests.length, 2);

  const missing = vb.synthesize("missing profile");
  eq("voicebox: a 404 plays nothing", await drain(missing), []);
  ok("voicebox: a 404 fails with the server's reason, not retried", /HTTP 404.*Profile not found/.test(missing.error?.message ?? ""));
  await vb.close();
  server.close();
}

// TTS-B against a fake gateway: `wake()` asks `/health` until it stops answering 429, then makes one short
// synthesis (the first after /health 200 took 28.7 s), once however often it is called. A sentence is one
// POST /v1/audio/speech whose raw PCM body becomes frames, the last marked final. At most 2 requests are
// open at once, and a sentence aborted while it waits never reaches the gateway.
{
  type Held = { body: Record<string, unknown>; key: string | undefined; res: ServerResponse };
  const requests: Held[] = [];
  let healthCalls = 0;
  let arrived: (() => void) | null = null;
  const pcm = (seconds: number) => Buffer.alloc(Math.round(seconds * 24000) * 2, 1);
  const server = createServer((req, res) => {
    if (req.method === "GET") {
      if (req.url !== "/modal/health") {
        res.writeHead(404).end();
        return;
      }
      healthCalls += 1;
      if (healthCalls === 1) res.writeHead(429, { "retry-after": "0" }).end();
      else res.writeHead(200, { "content-type": "application/json" }).end('{"status":"ok"}');
      return;
    }
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      const held = { body: JSON.parse(raw) as Record<string, unknown>, key: req.headers["x-api-key"] as string | undefined, res };
      requests.push(held);
      if (held.body.ref_text === "broken") res.writeHead(500).end("engine error");
      else if (held.body.input === "Hello.") res.writeHead(200, { "content-type": "audio/pcm" }).end(pcm(0.4));
      else if (held.body.input === "bad request") res.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"ref_audio missing"}}');
      else arrived?.();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${(server.address() as { port: number }).port}/modal`;
  const nextRequest = () => new Promise<void>((r) => (arrived = r));
  const answer = (held: Held, seconds: number) => {
    held.res.writeHead(200, { "content-type": "audio/pcm" });
    // Odd split points: a sample may straddle two chunks.
    const body = pcm(seconds);
    held.res.write(body.subarray(0, 1001));
    held.res.end(body.subarray(1001));
  };
  const drain = async (stream: tts.ChunkedStream) => {
    const frames: { samples: number; final: boolean }[] = [];
    for await (const audio of stream) frames.push({ samples: audio.frame.samplesPerChannel, final: audio.final });
    return frames;
  };

  const ttsB = new TtsBTTS({ baseUrl: `${root}/`, apiKey: "gw-key", refAudio: "data:audio/wav;base64,UklGRg==", refText: "Hello there.", language: "English" });
  ttsB.on("error", () => undefined); // a failed stream also emits on the TTS; with no listener that would throw
  eq("tts-b: wake() waits out the 429, then makes one warm-up synthesis", await ttsB.wake(), true);
  eq("tts-b: the wake-up asked /health until it answered 200", healthCalls, 2);
  eq("tts-b: the warm-up is one short real synthesis", requests.map((r) => r.body.input), ["Hello."]);
  eq("tts-b: a second wake() shares the first (no extra /health, no extra synthesis)", [await ttsB.wake(), healthCalls, requests.length], [true, 2, 1]);
  requests.length = 0;

  const gone = new AbortController();
  let r1 = nextRequest();
  const first = drain(ttsB.synthesize("First sentence. "));
  await r1;
  r1 = nextRequest();
  const second = drain(ttsB.synthesize("Second sentence. "));
  await r1;
  const third = drain(ttsB.synthesize("Third sentence. ", undefined, gone.signal));
  await new Promise((r) => setTimeout(r, 50));
  eq("tts-b: only 2 requests are open at once", requests.length, 2);
  gone.abort();
  eq("tts-b: a sentence aborted in line yields nothing", await third, []);
  answer(requests[0]!, 0.5);
  const firstFrames = await first;
  const { body, key } = requests[0]!;
  eq(
    "tts-b: the request streams raw PCM of the sentence in the cloned voice",
    [key, body.model, body.input, body.language, body.ref_audio, body.ref_text, body.response_format, body.stream, body.stream_format],
    ["gw-key", "Qwen/Qwen3-TTS-12Hz-1.7B-Base", "First sentence. ", "English", "data:audio/wav;base64,UklGRg==", "Hello there.", "pcm", true, "audio"],
  );
  eq("tts-b: every sample of the PCM body is played", firstFrames.reduce((n, f) => n + f.samples, 0), 12000);
  eq("tts-b: only the last frame is final", firstFrames.map((f) => f.final).lastIndexOf(false), firstFrames.length - 2);
  ok("tts-b: the last frame is final", firstFrames.at(-1)?.final === true);
  answer(requests[1]!, 0.1);
  await second;
  await new Promise((r) => setTimeout(r, 50));
  eq("tts-b: the aborted sentence never reached the gateway", requests.length, 2);

  const refused = ttsB.synthesize("bad request");
  eq("tts-b: a 400 plays nothing", await drain(refused), []);
  ok("tts-b: a 400 fails with the gateway's reason, not retried", /HTTP 400.*ref_audio missing/.test(refused.error?.message ?? "") && refused.error instanceof APIStatusError && !refused.error.retryable);
  await ttsB.close();

  // A wake-up the gateway refuses (bad key, wrong URL) resolves false at once and sends no synthesis.
  const sent = requests.length;
  const refusedWake = new TtsBTTS({ baseUrl: `${root}/nowhere`, apiKey: "k", refAudio: "x", refText: "x", language: "English" });
  eq("tts-b: a refused wake-up resolves false", await refusedWake.wake(), false);
  eq("tts-b: a refused wake-up sends no synthesis", requests.length, sent);
  eq("tts-b: the default wake-up limit is 10 min", refusedWake.wakeLimitMs, 600_000);
  // A warm-up synthesis that fails means the voice cannot speak: wake() says so, and the worker ends the lesson.
  const brokenVoice = new TtsBTTS({ baseUrl: root, apiKey: "k", refAudio: "x", refText: "broken", language: "English" });
  eq("tts-b: a failed warm-up synthesis makes wake() false", await brokenVoice.wake(), false);
  server.close();
}

// Voicebox over ws (phase 2): a reply is one /tts/ws session on a socket that already sent `start`.
// Text goes out as it is written and the end of input as `end`; the PCM frames come back on the same
// socket. The next reply gets a parked socket. Barge-in sends `cancel` and closes the socket.
{
  const server = new WebSocketServer({ port: 0 });
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as { port: number }).port;
  const sessions: { start?: Record<string, unknown>; texts: string[]; flushes: number; cancelled: boolean; closed: boolean }[] = [];
  server.on("connection", (ws) => {
    const session = { texts: [] as string[], flushes: 0, cancelled: false, closed: false } as (typeof sessions)[number];
    sessions.push(session);
    ws.on("close", () => (session.closed = true));
    ws.on("message", (data) => {
      const message = JSON.parse(data.toString()) as { type: string; text?: string } & Record<string, unknown>;
      const send = (payload: object) => ws.send(JSON.stringify(payload));
      if (message.type === "start") {
        session.start = message;
        send({ type: "ready", sample_rate: 24000, channels: 1, format: "s16le", engine: "qwen" });
      } else if (message.type === "text") {
        session.texts.push(message.text ?? "");
        if (message.text === "Long. ") {
          send({ type: "segment_start", id: 1, text: "Long." });
          ws.send(Buffer.alloc(14400, 1)); // the first 0.3 s; the rest never comes before the barge-in
        }
      } else if (message.type === "flush") {
        session.flushes += 1;
      } else if (message.type === "cancel") {
        session.cancelled = true;
        send({ type: "cancelled" });
      } else if (message.type === "end") {
        // Like the server: one segment per sentence, trimmed, so the paragraph breaks are gone.
        const sentences = session.texts.join("").split(/(?<=[.!?])\s+/).filter(Boolean);
        sentences.forEach((text, i) => {
          send({ type: "segment_start", id: i + 1, text: text.trim() });
          // 0.25 s of audio in two frames with an odd split: a sample straddles them.
          const pcm = Buffer.alloc(12000, 1);
          ws.send(pcm.subarray(0, 1001));
          ws.send(pcm.subarray(1001));
          send({ type: "segment_end", id: i + 1, first_chunk_ms: 9, audio_ms: 250 });
        });
        send({ type: "end" });
        ws.close();
      }
    });
  });

  const vb = new VoiceboxTTS({ url: `http://127.0.0.1:${port}`, profileId: "p-ws", language: "en", modelSize: "1.7B", intervalMs: 160, transport: "ws" });
  vb.on("error", () => undefined);
  ok("voicebox ws: the TTS streams text in", vb.capabilities.streaming);
  const speak = async (pieces: string[], abortAfterFirstFrame = false) => {
    const stream = vb.stream();
    void (async () => {
      for (const piece of pieces) {
        stream.pushText(piece);
        await new Promise((r) => setTimeout(r, 10));
      }
      // A barged-in reply is still being written when the learner speaks.
      if (abortAfterFirstFrame) return;
      stream.flush();
      stream.endInput();
    })();
    const frames: { samples: number; final: boolean }[] = [];
    let ended = false;
    const drain = (async () => {
      for await (const audio of stream) {
        if (audio === tts.SynthesizeStream.END_OF_STREAM) {
          ended = true;
          break;
        }
        frames.push({ samples: audio.frame.samplesPerChannel, final: audio.final });
        if (abortAfterFirstFrame) {
          stream.close();
          break;
        }
      }
    })();
    await Promise.race([drain, new Promise((r) => setTimeout(r, 3000))]);
    return { frames, ended };
  };

  vb.warm();
  await new Promise((r) => setTimeout(r, 100)); // the parked socket is open and ready
  eq("voicebox ws: warm() opens one socket and sends start with the profile", [sessions.length, sessions[0]?.start?.profile_id, sessions[0]?.start?.interval_ms], [1, "p-ws", 160]);
  const reply = await speak(["Hello there, ", "and welcome back. ", "Today: weather."]);
  ok("voicebox ws: the reply reaches its end", reply.ended);
  eq("voicebox ws: every piece of text goes out in order", sessions[0]!.texts.join(""), "Hello there, and welcome back. Today: weather.");
  ok("voicebox ws: a framework flush is forwarded", sessions[0]!.flushes >= 1);
  // 2 sentences of 6000 samples and 250 ms (6000 samples) of silence between them, none after the last.
  eq("voicebox ws: every sample is played, with a sentence pause between the 2 sentences", reply.frames.reduce((n, f) => n + f.samples, 0), 18000);
  ok("voicebox ws: only the last frame is final", reply.frames.at(-1)?.final === true && reply.frames.slice(0, -1).every((f) => !f.final));
  await new Promise((r) => setTimeout(r, 100));
  const paragraphs = await speak(["Line one. ", "Line two.\n\n", "Para two, ", "the end."]);
  // 3 sentences (18000) + a sentence pause (6000) + a paragraph pause of 600 ms (14400).
  eq("voicebox ws: a paragraph break gets the longer pause", paragraphs.frames.reduce((n, f) => n + f.samples, 0), 38400);

  await new Promise((r) => setTimeout(r, 100));
  const before = sessions.length;
  const bargeIn = await speak(["Long. ", "More text that nobody hears. "], true);
  await new Promise((r) => setTimeout(r, 100));
  const session = sessions[before - 1]!;
  ok("voicebox ws: the second reply used the socket parked while the first was speaking", session.texts[0] === "Long. ");
  ok("voicebox ws: barge-in played the audio that came before it", bargeIn.frames.length > 0 && !bargeIn.ended);
  ok("voicebox ws: barge-in sends cancel and closes the socket", session.cancelled && session.closed);
  await vb.close();
  server.close();
}

// Customization overrides → what the session builds. Absent overrides are the version as written.
{
  eq(
    "overrides: none",
    sessionVoice({ stt: "voicebox-qwen-asr-0.6b", tts: "voicebox-local-woman-2" }),
    { stt: { profile: "voicebox-qwen-asr-0.6b", options: {} }, tts: { profile: "voicebox-local-woman-2", options: {} }, applied: [] },
  );
  eq(
    "overrides: `profile` replaces the version's own; other keys go to the profile, whatever they are",
    sessionVoice({
      stt: "voicebox-qwen-asr-0.6b",
      tts: "voicebox-local-woman-2",
      overrides: { stt: { profile: "deepgram" }, tts: { model: "0.6B", voice: "v1", instruct: "slowly" } },
    }),
    {
      stt: { profile: "deepgram", options: {} },
      tts: { profile: "voicebox-local-woman-2", options: { model: "0.6B", voice: "v1", instruct: "slowly" } },
      applied: ["stt.profile=deepgram", "tts.model=0.6B", "tts.voice=v1", "tts.instruct=slowly"],
    },
  );
  eq(
    "overrides: a non-string profile and a non-value option are dropped",
    sessionVoice({ stt: "a", overrides: { stt: { profile: 3 }, tts: { voice: { x: 1 } as unknown as string } } }),
    { stt: { profile: "a", options: {} }, tts: { profile: undefined, options: {} }, applied: [] },
  );
}

// STT profiles: a version names one; an unknown name falls back to Deepgram; each Voicebox profile is one fixed
// model on this Mac.
{
  eq("stt: no profile named means Deepgram", resolveSttProfile(undefined).id, "deepgram");
  eq("stt: an unknown profile falls back, flagged", [resolveSttProfile("nope").id, resolveSttProfile("nope").fellBack], ["deepgram", true]);
  const voiceboxModels = {
    "voicebox-qwen-asr-0.6b": "qwen-asr-0.6B",
    "voicebox-qwen-asr-1.7b": "qwen-asr-1.7B",
    "voicebox-whisper-turbo": "whisper-turbo",
    "voicebox-whisper-base": "whisper-base",
  };
  eq("stt: one Mac Voicebox profile per model", Object.keys(STT_PROFILES).filter((id) => id.startsWith("voicebox-") && !id.startsWith("voicebox-remote-")), Object.keys(voiceboxModels));
  eq("stt: one tunnel Voicebox profile per model", Object.keys(STT_PROFILES).filter((id) => id.startsWith("voicebox-remote-")), Object.keys(voiceboxModels).map((id) => id.replace("voicebox-", "voicebox-remote-")));
  for (const id of Object.keys(voiceboxModels)) eq(`stt: ${id} needs no secret`, missingSttSecrets(STT_PROFILES[id]!), []);
  const saved = { ...process.env };
  process.env.VOICEBOX_LOCAL_STT_URL = "http://127.0.0.1:18000/";
  for (const [id, model] of Object.entries(voiceboxModels)) {
    const built = createSttFor(id) as VoiceboxSTT;
    eq(`stt: ${id} asks for ${model} on VOICEBOX_LOCAL_STT_URL, language detected`, [built.opts.url, built.opts.model, built.opts.language], ["http://127.0.0.1:18000", model, undefined]);
  }
  delete process.env.VOICEBOX_STT_URL;
  delete process.env.VOICEBOX_API_KEY;
  let remoteMessage = "";
  try {
    createSttFor("voicebox-remote-qwen-asr-0.6b");
  } catch (error) {
    remoteMessage = error instanceof Error ? error.message : String(error);
  }
  ok("stt: a tunnel Voicebox profile without its URL and key refuses to build, naming both", remoteMessage.includes("VOICEBOX_STT_URL") && remoteMessage.includes("VOICEBOX_API_KEY"));
  Object.assign(process.env, { VOICEBOX_STT_URL: "https://stt.example", VOICEBOX_API_KEY: "tunnel-key" });
  const remote = createSttFor("voicebox-remote-qwen-asr-0.6b") as VoiceboxSTT;
  eq("stt: a tunnel Voicebox profile uses VOICEBOX_STT_URL and the key", [remote.opts.url, remote.opts.apiKey, remote.opts.model], ["https://stt.example", "tunnel-key", "qwen-asr-0.6B"]);
  eq("stt: a Mac Voicebox profile ignores the tunnel and the key", [(createSttFor("voicebox-qwen-asr-0.6b") as VoiceboxSTT).opts.url, (createSttFor("voicebox-qwen-asr-0.6b") as VoiceboxSTT).opts.apiKey], ["http://127.0.0.1:18000", undefined]);
  delete process.env.DEEPGRAM_API_KEY;
  let message = "";
  try {
    createSttFor("deepgram");
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  ok("stt: Deepgram without its key refuses to build, naming the variable", message.includes("DEEPGRAM_API_KEY"));
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
}

// Voicebox STT over /stt/ws (the Python plugin's tests, tests/test_plugins.py): `start` asks for 16 kHz, audio goes
// out as binary, the four segment events map to speech events, a flush is `end_segment`, the end of input is `end`.
{
  const server = new WebSocketServer({ port: 0 });
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as { port: number }).port;
  const sessions: { start?: Record<string, unknown>; bytes: number[]; endSegments: number; ended: boolean }[] = [];
  server.on("connection", (ws) => {
    const session = { bytes: [] as number[], endSegments: 0, ended: false } as (typeof sessions)[number];
    sessions.push(session);
    const send = (payload: object) => ws.send(JSON.stringify(payload));
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        session.bytes.push((data as Buffer).byteLength);
        if (session.bytes.length === 1 && session.start?.vad) {
          send({ type: "speech_start", segment_id: 1, start_s: 0.1 });
          send({ type: "interim", segment_id: 1, text: "hel", stable_text: "" });
        }
        return;
      }
      const message = JSON.parse(data.toString()) as { type: string } & Record<string, unknown>;
      if (message.type === "start") {
        session.start = message;
        if (message.model === "missing") send({ type: "error", message: "Qwen3-ASR 9B is not downloaded" });
        else send({ type: "ready", model: message.model, sample_rate: 16000, vad: message.vad, capabilities: { interim_results: true } });
      } else if (message.type === "end_segment") {
        session.endSegments += 1;
        send({ type: "speech_end", segment_id: 1, end_s: 0.9 });
        send({ type: "final", segment_id: 1, text: "hello", language: "en", start_s: 0.1, end_s: 0.9 });
      } else if (message.type === "end") {
        session.ended = true;
        if (session.start?.model === "open-at-end") send({ type: "speech_start", segment_id: 2, start_s: 1 });
        if (session.start?.vad === false) {
          send({ type: "final", segment_id: 1, text: "good", language: "en", start_s: 0, end_s: 0.4 });
          send({ type: "final", segment_id: 2, text: "morning", language: "en", start_s: 0.5, end_s: 1 });
        }
        send({ type: "end" });
        ws.close();
      }
    });
  });

  const errors: { message: string; recoverable: boolean }[] = [];
  const make = (model: string) => {
    const vb = new VoiceboxSTT({ url: `http://127.0.0.1:${port}/`, model, interim: true, interimIntervalMs: 500, maxSegmentS: 30 });
    vb.on("error", (e) => errors.push({ message: e.error.message, recoverable: e.recoverable }));
    return vb;
  };
  const frame = (rate: number, ms: number) => new AudioFrame(new Int16Array((rate * ms) / 1000).fill(100), rate, 1, (rate * ms) / 1000);
  const collect = async (stream: stt.SpeechStream) => {
    const events: stt.SpeechEvent[] = [];
    const drain = (async () => {
      for await (const event of stream) events.push(event);
    })();
    await Promise.race([drain, new Promise((r) => setTimeout(r, 3000))]);
    stream.close();
    return events;
  };

  const vb = make("qwen-asr-0.6B");
  ok("voicebox stt: interim results are off until the server says so", !vb.capabilities.interimResults);
  const stream = vb.stream();
  for (let i = 0; i < 5; i += 1) stream.pushFrame(frame(48000, 20));
  await new Promise((r) => setTimeout(r, 100));
  stream.flush();
  await new Promise((r) => setTimeout(r, 50));
  stream.endInput();
  const events = await collect(stream);
  const S = stt.SpeechEventType;
  eq("voicebox stt: start asks for 16 kHz with the server VAD, interim on, and the model", [sessions[0]?.start?.sample_rate, sessions[0]?.start?.vad, sessions[0]?.start?.interim, sessions[0]?.start?.model], [16000, true, true, "qwen-asr-0.6B"]);
  ok("voicebox stt: interim results follow the server's ready", vb.capabilities.interimResults);
  const sent = sessions[0]!.bytes.reduce((n, b) => n + b, 0);
  ok(`voicebox stt: 100 ms at 48 kHz goes out as about 100 ms of 16 kHz PCM16 (${sent} bytes)`, sent > 2000 && sent <= 3200);
  eq("voicebox stt: the events map in the server's order", events.map((e) => e.type), [S.START_OF_SPEECH, S.INTERIM_TRANSCRIPT, S.END_OF_SPEECH, S.FINAL_TRANSCRIPT]);
  eq("voicebox stt: the final carries the text, language and times", [events[3]?.alternatives?.[0].text, events[3]?.alternatives?.[0].language, events[3]?.requestId], ["hello", "en", "1"]);
  ok("voicebox stt: final times are in seconds on the stream clock", Math.abs((events[3]?.alternatives?.[0].endTime ?? 0) - 0.9) < 0.5);
  eq("voicebox stt: a flush is end_segment, the end of input is end", [sessions[0]!.endSegments, sessions[0]!.ended], [1, true]);

  const open = make("open-at-end");
  const openStream = open.stream();
  openStream.pushFrame(frame(16000, 20));
  await new Promise((r) => setTimeout(r, 50));
  openStream.endInput();
  const openEvents = await collect(openStream);
  eq("voicebox stt: a stream that ends inside speech still ends the speech", openEvents.map((e) => e.type).slice(-1), [S.END_OF_SPEECH]);

  const before = sessions.length;
  const refused = make("missing");
  const refusedEvents = await collect(refused.stream());
  eq("voicebox stt: a refused start yields nothing", refusedEvents, []);
  eq("voicebox stt: a refused start is tried once, not retried", sessions.length - before, 1);
  ok("voicebox stt: a refused start reports the server's reason as unrecoverable", errors.some((e) => !e.recoverable && e.message.includes("not downloaded")));

  const batch = make("qwen-asr-0.6B");
  const result = await batch.recognize(frame(16000, 250));
  const batchSession = sessions.at(-1)!;
  eq("voicebox stt: recognize sends one segment with no server VAD", [batchSession.start?.vad, batchSession.bytes], [false, [8000]]);
  eq("voicebox stt: recognize joins the finals", [result.type, result.alternatives?.[0].text], [S.FINAL_TRANSCRIPT, "good morning"]);
  server.close();
}

// Voicebox YK main server with TTS/STT workers: it accepts /tts/ws and /stt/ws and closes at once with
// 1008 and the worker's URL. Both adapters fail on that close with the reason, not after a timeout.
{
  const saved = process.env.VOICEBOX_LOCAL_STT_URL;
  delete process.env.VOICEBOX_LOCAL_STT_URL;
  eq("stt: Voicebox STT defaults to the STT worker", (createSttFor("voicebox-qwen-asr-0.6b") as VoiceboxSTT).opts.url, "http://127.0.0.1:17495");
  if (saved !== undefined) process.env.VOICEBOX_LOCAL_STT_URL = saved;

  const server = new WebSocketServer({ port: 0 });
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as { port: number }).port;
  const authHeaders: (string | undefined)[] = [];
  server.on("connection", (ws, req) => {
    authHeaders.push(req.headers.authorization);
    ws.close(1008, `${req.url} runs on the worker at http://127.0.0.1:17494`);
  });

  const t0 = Date.now();
  const sttError = await new VoiceboxSTT({ url: `http://127.0.0.1:${port}`, apiKey: "stt-key", model: "qwen-asr-0.6B", interim: true, interimIntervalMs: 500, maxSegmentS: 30 })
    .open({ type: "start" }, 5000)
    .then(() => "", (error: Error) => error.message);
  eq("voicebox stt: the API key goes out as a Bearer header", authHeaders[0], "Bearer stt-key");
  ok(`voicebox stt: a main-server refusal fails at once with its reason (${Date.now() - t0}ms)`, sttError.includes("1008") && sttError.includes("runs on the worker") && Date.now() - t0 < 2000);

  const vb = new VoiceboxTTS({ url: `http://127.0.0.1:${port}`, profileId: "p", language: "en", modelSize: "1.7B", intervalMs: 320, transport: "ws" });
  const ttsErrors: string[] = [];
  vb.on("error", (e: { error?: Error }) => ttsErrors.push(e.error?.message ?? String(e)));
  const t1 = Date.now();
  const stream = vb.stream();
  stream.pushText("Hello. ");
  stream.endInput();
  await Promise.race([
    (async () => {
      for await (const _ of stream) void _;
    })().catch(() => undefined),
    new Promise((r) => setTimeout(r, 5000)),
  ]);
  ok(`voicebox ws: a main-server refusal fails at once with its reason (${Date.now() - t1}ms)`, ttsErrors.some((m) => m.includes("1008") && m.includes("runs on the worker")) && Date.now() - t1 < 4000);
  await vb.close();
  server.close();
}

// LLM registry: a profile key, any claude-* id (every existing version) and an unknown id.
{
  const claude = resolveLlmProfile("claude-sonnet-4-6");
  eq("llm: a claude id stays Claude on that model", [claude.id, claude.fellBack, claude.profile.label], ["claude-sonnet-4-6", false, "Claude (claude-sonnet-4-6)"]);
  ok("llm: a custom key resolves to its profile", resolveLlmProfile("custom-qwen3-32b").profile === LLM_PROFILES["custom-qwen3-32b"]);
  const unknown = resolveLlmProfile("gpt-nope");
  eq("llm: an unknown id falls back to Claude on DEFAULT_MODEL", [unknown.id, unknown.fellBack], [DEFAULT_MODEL, true]);
  eq("llm: no id is the default, not a fallback", [resolveLlmProfile(undefined).id, resolveLlmProfile(undefined).fellBack], [DEFAULT_MODEL, false]);
}

// OpenAiCompatLLM against a fake Chat Completions SSE server: text, a tool call split over chunks,
// usage, onCompletion, max_tokens and tools in the request, and a 400 that fails without a retry.
{
  const bodies: Record<string, unknown>[] = [];
  const auths: (string | undefined)[] = [];
  const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      bodies.push(JSON.parse(raw) as Record<string, unknown>);
      auths.push(req.headers.authorization);
      if (bodies.length > 1) {
        res.writeHead(400).end('{"error":"bad model"}');
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      // One event split across two writes: the parser must buffer a partial line.
      const first = sse({ id: "req-1", choices: [{ delta: { role: "assistant", content: "Hel" } }] });
      res.write(first.slice(0, 20));
      setTimeout(() => {
        res.write(first.slice(20));
        res.write(sse({ id: "req-1", choices: [{ delta: { content: "lo." } }] }));
        res.write(sse({ id: "req-1", choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "lesson_complete", arguments: "" } }] } }] }));
        res.write(sse({ id: "req-1", choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "{}" } }] } }] }));
        res.write(sse({ id: "req-1", choices: [{ delta: {}, finish_reason: "tool_calls" }] }));
        res.write(sse({ id: "req-1", choices: [], usage: { prompt_tokens: 50, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 32 } } }));
        res.end("data: [DONE]\n\n");
      }, 20);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;

  const completions: [string, string, number][] = [];
  const model = new OpenAiCompatLLM({
    baseUrl: `http://127.0.0.1:${port}/v1/`,
    model: "Qwen/Qwen3-32B",
    apiKey: "llm-key",
    maxTokens: 400,
    onCompletion: (id, text, info) => completions.push([id, text, info.toolCalls]),
  });
  const llmErrors: string[] = [];
  model.on("error", (e: { error?: Error }) => llmErrors.push(e.error?.message ?? String(e)));
  const chatCtx = lkllm.ChatContext.empty();
  chatCtx.addMessage({ role: "system", content: "You are a tutor." });
  chatCtx.addMessage({ role: "user", content: "Hi" });
  const toolCtx = { lesson_complete: lkllm.tool({ description: "End the lesson.", parameters: z.object({}), execute: async () => undefined }) };
  const got = await model.chat({ chatCtx, toolCtx }).collect();
  eq("openai-compat: streamed text", got.text, "Hello.");
  eq("openai-compat: a tool call joined from its pieces", got.toolCalls.map((c) => [c.callId, c.name, c.args]), [["call-1", "lesson_complete", "{}"]]);
  eq("openai-compat: usage", [got.usage?.promptTokens, got.usage?.completionTokens, got.usage?.promptCachedTokens], [50, 7, 32]);
  eq("openai-compat: onCompletion gets the whole reply", completions, [["req-1", "Hello.", 1]]);
  const sent = bodies[0]!;
  eq("openai-compat: model, max_tokens and stream usage go out", [sent.model, sent.max_tokens, sent.stream, sent.stream_options], ["Qwen/Qwen3-32B", 400, true, { include_usage: true }]);
  eq("openai-compat: messages in OpenAI format", sent.messages, [{ role: "system", content: "You are a tutor." }, { role: "user", content: "Hi" }]);
  eq("openai-compat: tools as functions", (sent.tools as { function: { name: string } }[]).map((t) => t.function.name), ["lesson_complete"]);
  eq("openai-compat: the key goes out as a Bearer header", auths[0], "Bearer llm-key");

  // The framework reports a failed stream as an `error` event on the LLM, not as a rejection.
  await model.chat({ chatCtx }).collect().catch(() => undefined);
  ok(`openai-compat: a 400 fails with its status (${llmErrors.join(" | ")})`, llmErrors.some((m) => m.includes("HTTP 400")));
  eq("openai-compat: a 400 is not retried", bodies.length, 2);
  server.close();
}

// The gateway shape (LLM-A Gemma 4 12B): the key in `x-api-key`, and a wake-up that repeats on 429
// until the container is up. `Retry-After: 0` keeps the check fast.
{
  const seen: { path: string; apiKey?: string; auth?: string }[] = [];
  const chatBodies: Record<string, unknown>[] = [];
  let healthCalls = 0;
  const server = createServer((req, res) => {
    seen.push({ path: req.url ?? "", apiKey: req.headers["x-api-key"] as string | undefined, auth: req.headers.authorization });
    if (req.method === "GET") {
      if (req.url !== "/modal/health") {
        res.writeHead(404).end();
        return;
      }
      healthCalls += 1;
      if (healthCalls === 1) res.writeHead(429, { "retry-after": "0" }).end("starting");
      else if (healthCalls === 2) res.writeHead(503, { "retry-after": "0" }).end("loading");
      else res.writeHead(200).end("ok");
      return;
    }
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      chatBodies.push(JSON.parse(raw) as Record<string, unknown>);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ id: "g-1", choices: [{ delta: { content: "Hi." } }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${(server.address() as { port: number }).port}/modal`;
  const model = new OpenAiCompatLLM({ baseUrl: `${root}/v1`, model: "gemma-4-12b", apiKey: "gw-key", apiKeyHeader: "x-api-key", wakeUrl: `${root}/health`, toolCalling: false });
  await (model as unknown as { _prewarmImpl(signal: AbortSignal): Promise<void> })._prewarmImpl(new AbortController().signal);
  eq("openai-compat: the wake-up repeats on 429 and 503 until 200", healthCalls, 3);
  eq("openai-compat: wake() after prewarm reports ready", await model.wake(), true);
  eq("openai-compat: prewarm and wake() share one wake-up (no extra /health)", healthCalls, 3);
  eq("openai-compat: a profile with a wake URL exposes its limit", model.wakeLimitMs !== undefined, true);
  const chatCtx = lkllm.ChatContext.empty();
  chatCtx.addMessage({ role: "user", content: "Hi" });
  const toolCtx = { lesson_complete: lkllm.tool({ description: "End the lesson.", parameters: z.object({}), execute: async () => undefined }) };
  const got = await model.chat({ chatCtx, toolCtx, toolChoice: "auto" }).collect();
  eq("openai-compat: a reply through the gateway shape", got.text, "Hi.");
  eq("openai-compat: toolCalling false sends no tools and no tool_choice", [chatBodies[0]?.tools, chatBodies[0]?.tool_choice], [undefined, undefined]);
  ok("openai-compat: every request carries x-api-key and no Bearer", seen.every((s) => s.apiKey === "gw-key" && s.auth === undefined));
  ok("openai-compat: chat goes to <base>/v1/chat/completions", seen.some((s) => s.path === "/modal/v1/chat/completions"));
  server.close();

  // A wake-up the endpoint refuses (bad key) resolves false at once, so the worker fails the lesson.
  const refusing = createServer((_req, res) => res.writeHead(401).end("no key"));
  await new Promise<void>((r) => refusing.listen(0, "127.0.0.1", r));
  const refusedUrl = `http://127.0.0.1:${(refusing.address() as { port: number }).port}/health`;
  const refused = new OpenAiCompatLLM({ baseUrl: "http://127.0.0.1:1/v1", model: "m", wakeUrl: refusedUrl });
  eq("openai-compat: a refused wake-up resolves false", await refused.wake(), false);
  refusing.close();
  eq("openai-compat: the default wake-up limit is 10 min", refused.wakeLimitMs, 600_000);

  // A starting gateway can hold the wake-up GET open (seen live, ~5 min): the limit still stops it.
  const holding = createServer(() => undefined);
  await new Promise<void>((r) => holding.listen(0, "127.0.0.1", r));
  const heldUrl = `http://127.0.0.1:${(holding.address() as { port: number }).port}/health`;
  const held = new OpenAiCompatLLM({ baseUrl: "http://127.0.0.1:1/v1", model: "m", wakeUrl: heldUrl, wakeLimitMs: 300 });
  const heldT0 = Date.now();
  eq("openai-compat: a wake-up GET that never answers gives up at the limit", await held.wake(), false);
  const heldMs = Date.now() - heldT0;
  ok(`openai-compat: the limit is a hard cap (${heldMs}ms for a 300ms limit)`, heldMs >= 280 && heldMs < 1500);
  holding.closeAllConnections();
  holding.close();
  eq("openai-compat: no wake URL means nothing to wait for", [await new OpenAiCompatLLM({ baseUrl: "http://x/v1", model: "m" }).wake(), new OpenAiCompatLLM({ baseUrl: "http://x/v1", model: "m" }).wakeLimitMs], [true, undefined]);

  const gemma = LLM_PROFILES["custom-gemma-4-12b"];
  eq("llm: the Gemma profile needs only its key", gemma?.secrets, ["GEMMA_API_KEY"]);
  ok("llm: custom-gemma-4-12b resolves to its profile", resolveLlmProfile("custom-gemma-4-12b").profile === gemma);
}

// STT-A (Qwen3-ASR, /v1beta/interactions) against a fake gateway: the wake-up repeats on 429 and then
// makes one warm-up transcription; a turn goes out as one base64 16 kHz mono WAV with a verbatim
// config, no diarization and no timestamps; a 429 mid-lesson is retried, not dropped; any other status fails.
{
  const seen: { path: string; apiKey?: string; body?: Record<string, unknown> }[] = [];
  let healthCalls = 0;
  let interactionCalls = 0;
  let status = 200;
  const server = createServer((req, res) => {
    const entry: (typeof seen)[number] = { path: req.url ?? "", apiKey: req.headers["x-api-key"] as string | undefined };
    seen.push(entry);
    if (req.url === "/modal/health") {
      healthCalls += 1;
      res.writeHead(healthCalls === 1 ? 429 : 200, { "retry-after": "0" }).end();
      return;
    }
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      entry.body = JSON.parse(raw) as Record<string, unknown>;
      interactionCalls += 1;
      if (status !== 200) {
        const s = status;
        status = 200; // one refusal, then the container is up
        res.writeHead(s, { "retry-after": "0" }).end(JSON.stringify({ error: { code: s } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: `int-${interactionCalls}`, status: "completed", language: "en", output_text: " Good morning. " }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${(server.address() as { port: number }).port}/modal/`;
  const sttA = new InteractionsSTT({ baseUrl: root, apiKey: "stt-a-key", model: "qwen3-asr-1.7b" });
  ok("stt-a: batch only, no interim text", !sttA.capabilities.streaming && !sttA.capabilities.interimResults);
  eq("stt-a: the wake-up resolves true", await sttA.waker.wake(), true);
  eq("stt-a: the wake-up repeats /health on 429, then makes one warm-up transcription", [healthCalls, interactionCalls], [2, 1]);
  eq("stt-a: the session's prewarm shares that wake-up", (sttA.prewarm(), await sttA.waker.wake(), [healthCalls, interactionCalls]), [2, 1]);
  const warm = seen.find((s) => s.path === "/modal/v1beta/interactions")!;
  const warmWav = Buffer.from(((warm.body?.input as { data: string }[])[0]!).data, "base64");
  eq("stt-a: the warm-up is 0.5 s of 16 kHz audio", warmWav.length, 44 + 16000);

  status = 429;
  const before = seen.length;
  const frame48 = new AudioFrame(new Int16Array(48000).fill(500), 48000, 1, 48000);
  const result = await sttA.recognize([frame48]);
  const tries = seen.slice(before).filter((s) => s.path === "/modal/v1beta/interactions");
  eq("stt-a: a 429 mid-lesson is retried, the turn is not dropped", [tries.length, result.type, result.alternatives?.[0]?.text], [2, stt.SpeechEventType.FINAL_TRANSCRIPT, "Good morning."]);
  eq("stt-a: the final carries the language, the request id and the audio length", [result.alternatives?.[0]?.language, result.requestId, result.alternatives?.[0]?.endTime], ["en", `int-${interactionCalls}`, 1]);
  const body = tries[1]!.body!;
  eq("stt-a: one inline file, verbatim, no language (auto-detect), no diarization or timestamps", [(body.input as { type: string }[]).map((i) => i.type), body.generation_config], [["file"], { transcription_config: { mode: "verbatim" } }]);
  const wav = Buffer.from(((body.input as { data: string }[])[0]!).data, "base64");
  eq("stt-a: the turn is a RIFF/WAVE PCM header", [wav.toString("ascii", 0, 4), wav.toString("ascii", 8, 12), wav.readUInt16LE(20)], ["RIFF", "WAVE", 1]);
  eq("stt-a: mono, 16 kHz, 16-bit", [wav.readUInt16LE(22), wav.readUInt32LE(24), wav.readUInt16LE(34)], [1, 16000, 16]);
  ok(`stt-a: 1 s at 48 kHz goes out as about 1 s of 16 kHz PCM16 (${wav.readUInt32LE(40)} bytes)`, Math.abs(wav.readUInt32LE(40) - 32000) <= 400);
  ok("stt-a: every call carries x-api-key", seen.every((s) => s.apiKey === "stt-a-key"));
  eq("stt-a: a pinned language goes in language_codes", new InteractionsSTT({ baseUrl: root, apiKey: "k", model: "m", language: "en" }).requestBody(Buffer.alloc(0)).generation_config, { transcription_config: { mode: "verbatim", language_codes: ["en"] } });

  status = 400;
  let refused = "";
  await sttA.recognize([frame48]).catch((e: unknown) => (refused = e instanceof Error ? e.message : String(e)));
  ok("stt-a: a 400 fails at once with the status", refused.includes("HTTP 400"));
  server.close();

  // The keep-alive pings /health while the lesson is open and stops with it.
  const pings: number[] = [];
  const pinged = createServer((_req, res) => (pings.push(Date.now()), res.writeHead(200).end()));
  await new Promise<void>((r) => pinged.listen(0, "127.0.0.1", r));
  const waker = new Waker({ url: `http://127.0.0.1:${(pinged.address() as { port: number }).port}/health`, headers: {}, name: "check", keepAliveMs: 40 });
  const lesson = new AbortController();
  waker.keepAlive(lesson.signal);
  await new Promise((r) => setTimeout(r, 150));
  lesson.abort();
  const atEnd = pings.length;
  await new Promise((r) => setTimeout(r, 100));
  ok(`keep-alive: /health every 40 ms while the lesson is open (${atEnd} pings)`, atEnd >= 2);
  eq("keep-alive: no ping after the lesson ends", pings.length, atEnd);
  pinged.close();
  eq("wake: STT-A keeps its container up, every 4 min", STT_A_KEEP_ALIVE_MS, 240_000);
}

// STT-B (Whisper turbo, WS /v1/listen) against a fake gateway: a 429 upgrade connects again; audio goes
// out only after Status ready, as 16 kHz PCM16; partials and finals map to speech events; a flush is
// Finalize, the end of input CloseStream; a Reconnect opens a new socket and the stream goes on.
{
  const server = new WebSocketServer({ port: 0, verifyClient: (_info, cb) => (upgrades += 1) === 1 ? cb(false, 429, "starting", { "retry-after": "0" }) : cb(true) });
  let upgrades = 0;
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as { port: number }).port;
  const sockets: { url: string; apiKey?: string; bytes: number; texts: string[] }[] = [];
  server.on("connection", (ws, req) => {
    const s = { url: req.url ?? "", apiKey: req.headers["x-api-key"] as string | undefined, bytes: 0, texts: [] as string[] };
    sockets.push(s);
    const send = (payload: object) => ws.send(JSON.stringify(payload));
    const results = (text: string, isFinal: boolean) =>
      send({ type: "Results", is_final: isFinal, start: 0.2, duration: 0.6, channel: { alternatives: [{ transcript: text, language: "en", confidence: 1 }] } });
    send({ type: "Status", state: "ready" });
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        s.bytes += (data as Buffer).byteLength;
        if (sockets.length === 1 && s.bytes === (data as Buffer).byteLength) results("hel", false);
        return;
      }
      const m = JSON.parse(data.toString()) as { type: string };
      s.texts.push(m.type);
      if (m.type === "Finalize") {
        results("hello", true);
        send({ type: "Reconnect" });
      } else if (m.type === "CloseStream") {
        send({ type: "Metadata", request_id: "r1" });
        ws.close(1000);
      }
    });
  });
  const sttB = new ListenSTT({ baseUrl: `http://127.0.0.1:${port}/modal`, apiKey: "stt-b-key", model: "whisper-large-v3-turbo" });
  ok("stt-b: streaming with interim text", sttB.capabilities.streaming && sttB.capabilities.interimResults);
  const frame = (rate: number, ms: number) => new AudioFrame(new Int16Array((rate * ms) / 1000).fill(100), rate, 1, (rate * ms) / 1000);
  const stream = sttB.stream();
  const events: stt.SpeechEvent[] = [];
  const drain = (async () => {
    for await (const event of stream) events.push(event);
  })();
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 100 && !cond(); i += 1) await new Promise((r) => setTimeout(r, 20));
  };
  // 20 ms before the socket is ready (the first upgrade gets 429): it must be held, not dropped.
  stream.pushFrame(frame(16000, 20));
  await until(() => sockets.length === 1);
  for (let i = 0; i < 5; i += 1) stream.pushFrame(frame(48000, 20));
  await until(() => events.length >= 2);
  stream.flush();
  await until(() => sockets.length === 2);
  stream.pushFrame(frame(16000, 20));
  await new Promise((r) => setTimeout(r, 50));
  stream.endInput();
  await Promise.race([drain, new Promise((r) => setTimeout(r, 3000))]);
  stream.close();
  const S = stt.SpeechEventType;
  eq("stt-b: a 429 upgrade connects again, a Reconnect opens a new socket", [upgrades, sockets.length], [3, 2]);
  eq("stt-b: the query asks for auto-detect, interim, 16 kHz linear16 mono", new URL(sockets[0]!.url, "ws://x").searchParams.toString(), "language=multi&interim_results=true&encoding=linear16&sample_rate=16000&channels=1");
  ok("stt-b: the path keeps the platform", sockets[0]!.url.startsWith("/modal/v1/listen?"));
  ok("stt-b: every socket carries x-api-key", sockets.every((s) => s.apiKey === "stt-b-key"));
  ok(`stt-b: 20 ms held while connecting + 100 ms at 48 kHz go out as about 120 ms of 16 kHz PCM16 (${sockets[0]!.bytes} bytes)`, sockets[0]!.bytes > 2640 && sockets[0]!.bytes <= 3840);
  eq("stt-b: the events map in order", events.map((e) => e.type), [S.START_OF_SPEECH, S.INTERIM_TRANSCRIPT, S.FINAL_TRANSCRIPT, S.END_OF_SPEECH]);
  eq("stt-b: the final carries the text and language", [events[2]?.alternatives?.[0]?.text, events[2]?.alternatives?.[0]?.language], ["hello", "en"]);
  eq("stt-b: a flush is Finalize; the end of input goes to the new socket as CloseStream", [sockets[0]!.texts, sockets[1]!.texts], [["Finalize"], ["CloseStream"]]);
  ok("stt-b: audio after the reconnect reaches the new socket", sockets[1]!.bytes > 0);
  eq("stt-b: an empty partial yields nothing", resultEvents({ type: "Results", is_final: false, channel: { alternatives: [{ transcript: " " }] } }, 0, "", false).events, []);
  server.close();
}

// The turn guard (turn-guard.ts): STT-B finals come seconds late, and each final that reaches the SDK is
// its own turn and interrupts the tutor. A final with no learner speech is dropped; a turn committed
// while speech still has no final waits for it and absorbs it (docs/2026-12-26-one-question-three-turns.md).
{
  const quiet = { log: () => undefined };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  eq("guard: the approved defaults (600 ms slack, 4 s cap)", [SPEECH_SLACK_MS, GATE_CAP_AFTER_SPEECH_MS], [600, 4000]);
  eq("guard: audioWindow puts a result on the wall clock", audioWindow({ start: 1.5, duration: 2 }, 10, [{ sample: 0, wallMs: 1000 }]), { startMs: 12_500, endMs: 14_500 });
  // A 30 s mute after 5 s of audio: the phone sent no frames, so the next sample is 30 s later on the wall clock.
  const muted = [{ sample: 0, wallMs: 1000 }, { sample: 5 * 16000, wallMs: 36_000 }];
  eq("guard: after a mute, audio maps past the gap; audio before it keeps its time", [wallAt(muted, 6), wallAt(muted, 2)], [37_000, 3000]);
  const spans = [{ startMs: 1000, endMs: 2000 }];
  eq("guard: hadSpeech — overlap, a gap wider than the slack, a gap inside the slack, an open span",
    [hadSpeech(spans, { startMs: 1500, endMs: 2500 }, 600, 9000), hadSpeech(spans, { startMs: 2700, endMs: 4000 }, 600, 9000),
      hadSpeech(spans, { startMs: 2500, endMs: 4000 }, 600, 9000), hadSpeech([{ startMs: 5000 }], { startMs: 8000, endMs: 8500 }, 600, 9000)],
    [true, false, true, true]);

  const g = new TurnGuard(quiet);
  const t = Date.now();
  g.userSpeech(true, t - 3000);
  g.userSpeech(false, t - 2000);
  eq("guard: a final with no learner speech is dropped, one with speech goes on",
    [g.onFinal("We'll be right back.", { startMs: t - 1000, endMs: t }, t), g.onFinal("Hello", { startMs: t - 3000, endMs: t - 2000 }, t)], ["drop", "forward"]);
  eq("guard: with no VAD span at all, finals go on (fail open)", new TurnGuard(quiet).onFinal("Hello", { startMs: t - 1000, endMs: t }, t), "forward");
  // The VAD reports the end after its silence window: 650 ms after the real end, which the final reaches.
  const late = new TurnGuard(quiet);
  late.userSpeech(true, t - 2000);
  late.userSpeech(false, t);
  late.onFinal("A whole question", { startMs: t - 2000, endMs: t - 650 }, t);
  eq("guard: a final that ends at the real end covers a span the VAD closed 650 ms later", (await late.complete()).waitedMs < 20, true);

  // RM_rAdRjVcBMwaG on its own times: "Would you" (02.76–03.26), a pause, "please repeat…" (03.95–07.12).
  // The second span ended 3.8 s ago, so with the real 4 s cap the turn may wait 200 ms more.
  const T = Date.now() - 10_920;
  const s = new TurnGuard(quiet);
  s.userSpeech(true, T + 2760);
  s.userSpeech(false, T + 3260);
  s.userSpeech(true, T + 3950);
  s.userSpeech(false, T + 7120);
  eq("guard: session replay — the fragment goes to the SDK and commits a turn", s.onFinal("Would you", { startMs: T + 2700, endMs: T + 3300 }, Date.now()), "forward");
  const absorbed: string[] = [];
  s.onAbsorbed = (text) => absorbed.push(text);
  const turn = s.complete();
  await sleep(50);
  eq("guard: session replay — the rest of the question is absorbed, not a second turn", s.onFinal("Please repeat one more time all words we have.", { startMs: T + 3950, endMs: T + 7100 }, Date.now()), "absorb");
  const merged = await turn;
  eq("guard: session replay — one message with the whole question", [merged.text, merged.merged], ["Please repeat one more time all words we have.", 1]);
  ok(`guard: session replay — the turn waited only for that final (${merged.waitedMs} ms)`, merged.waitedMs >= 40 && merged.waitedMs < 200);
  eq("guard: session replay — the hallucination after the speech is dropped", s.onFinal("We'll be right back.", { startMs: T + 8000, endMs: T + 10_900 }, Date.now()), "drop");
  eq("guard: session replay — only the absorbed final is handed back for the captions", absorbed, ["Please repeat one more time all words we have."]);

  const two = new TurnGuard(quiet);
  const n = Date.now();
  two.userSpeech(true, n - 5000);
  two.userSpeech(false, n - 4000);
  two.onFinal("What is robustness?", { startMs: n - 5000, endMs: n - 4000 }, n);
  const first = await two.complete();
  eq("guard: a question with its final does not wait", [first.text, first.waitedMs < 20], ["", true]);
  two.userSpeech(true, n - 1000);
  two.userSpeech(false, n - 500);
  eq("guard: the next question after a pause is its own turn", two.onFinal("And faith?", { startMs: n - 1000, endMs: n - 500 }, Date.now()), "forward");

  const capped = new TurnGuard({ ...quiet, capMs: 100 });
  capped.userSpeech(true, Date.now() - 400);
  capped.userSpeech(false, Date.now());
  const gaveUp = await capped.complete();
  ok(`guard: no final — the turn goes on when the cap ends (${gaveUp.waitedMs} ms, no text)`, gaveUp.text === "" && gaveUp.waitedMs >= 80 && gaveUp.waitedMs < 300);
  eq("guard: a final after the cap is not absorbed: it reaches the SDK", capped.onFinal("late", { startMs: Date.now() - 400, endMs: Date.now() }, Date.now()), "forward");

  const open = new TurnGuard({ ...quiet, capMs: 300 });
  const o = Date.now();
  open.userSpeech(true, o);
  const waitingOpen = open.complete();
  await sleep(30);
  open.userSpeech(false, Date.now());
  await sleep(30);
  eq("guard: still speaking at the commit — its final is absorbed once it comes", open.onFinal("the rest", { startMs: o, endMs: Date.now() - 30 }, Date.now()), "absorb");
  eq("guard: still speaking at the commit — merged into the turn", (await waitingOpen).text, "the rest");

  const fresh = new TurnGuard({ ...quiet, capMs: 1500 });
  const a = Date.now();
  fresh.userSpeech(true, a - 2000);
  fresh.userSpeech(false, a - 1000);
  const waitingA = fresh.complete();
  await sleep(10);
  const b = Date.now();
  fresh.userSpeech(true, b);
  fresh.userSpeech(false, b + 30);
  eq("guard: new speech during the wait is not absorbed into the old turn", fresh.onFinal("a new question", { startMs: b, endMs: b + 30 }, Date.now()), "forward");
  eq("guard: the old speech's final is absorbed", fresh.onFinal("the old one", { startMs: a - 2000, endMs: a - 1000 }, Date.now()), "absorb");
  eq("guard: only the old speech joins the turn", (await waitingA).text, "the old one");

  // The plugin: a final the guard drops never reaches the framework; the open segment still ends.
  const server = new WebSocketServer({ port: 0 });
  await new Promise((r) => server.once("listening", r));
  server.on("connection", (ws) => {
    const results = (text: string, isFinal: boolean) =>
      ws.send(JSON.stringify({ type: "Results", is_final: isFinal, start: 0, duration: 0.02, channel: { alternatives: [{ transcript: text, language: "en", confidence: 1 }] } }));
    ws.send(JSON.stringify({ type: "Status", state: "ready" }));
    let sent = false;
    ws.on("message", (_data, isBinary) => {
      if (!isBinary || sent) return;
      sent = true;
      results("We'll", false);
      results("We'll be right back.", true);
    });
  });
  const guarded = new ListenSTT({ baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/modal`, apiKey: "k", model: "whisper-large-v3-turbo" });
  guarded.guard = new TurnGuard(quiet);
  guarded.guard.userSpeech(true, Date.now() - 60_000);
  guarded.guard.userSpeech(false, Date.now() - 59_000);
  const gs = guarded.stream();
  const got: stt.SpeechEvent[] = [];
  const draining = (async () => {
    for await (const event of gs) got.push(event);
  })();
  gs.pushFrame(new AudioFrame(new Int16Array(320).fill(100), 16000, 1, 320));
  for (let i = 0; i < 100 && got.length < 3; i += 1) await sleep(20);
  gs.endInput();
  await Promise.race([draining, sleep(500)]);
  gs.close();
  const E = stt.SpeechEventType;
  eq("guard: plugin — a dropped final does not reach the framework; the segment still ends", got.map((e) => e.type), [E.START_OF_SPEECH, E.INTERIM_TRANSCRIPT, E.END_OF_SPEECH]);
  server.close();
}

// Finalize at the local end of speech (step 4 of docs/2026-12-26-one-question-three-turns.md): the session
// VAD's stop sends Finalize to STT-B after a short delay, new speech cancels it, a closed stream is skipped.
{
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const texts: string[] = [];
  const server = new WebSocketServer({ port: 0 });
  await new Promise((r) => server.once("listening", r));
  server.on("connection", (ws) => {
    ws.send(JSON.stringify({ type: "Status", state: "ready" }));
    ws.on("message", (data, isBinary) => {
      if (!isBinary) texts.push((JSON.parse(data.toString()) as { type: string }).type);
    });
  });
  const fin = new ListenSTT({ baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/modal`, apiKey: "k", model: "whisper-large-v3-turbo" });
  const fs = fin.stream();
  const drain = (async () => {
    for await (const _event of fs) void _event;
  })();
  fs.pushFrame(new AudioFrame(new Int16Array(320).fill(100), 16000, 1, 320));
  for (let i = 0; i < 50 && texts.length === 0 && fin.streams.size === 1; i += 1) await sleep(10);
  await sleep(50);
  fin.userSpeech(false, 30);
  await sleep(120);
  eq("finalize: the VAD's end of speech sends Finalize after the delay", texts, ["Finalize"]);
  fin.userSpeech(false, 60);
  await sleep(20);
  fin.userSpeech(true);
  await sleep(120);
  eq("finalize: speech within the delay cancels it", texts, ["Finalize"]);
  eq("finalize: the open stream is tracked", fin.streams.size, 1);
  fs.endInput();
  await Promise.race([drain, sleep(500)]);
  fs.close();
  await sleep(50);
  let threw = false;
  try {
    fin.finalize();
  } catch {
    threw = true;
  }
  ok("finalize: a stream that ended is skipped without a throw", !threw && !texts.slice(1).includes("Finalize"));
  eq("finalize: a stream that ended leaves the set", fin.streams.size, 0);
  server.close();
}

// The STT profiles of our own endpoints: each needs its key and names its gateway.
{
  const saved = { ...process.env };
  delete process.env.SST_A_API_KEY;
  delete process.env.STT_B_API_KEY;
  eq("stt: STT-A needs SST_A_API_KEY (this spelling), STT-B needs STT_B_API_KEY", [missingSttSecrets(STT_PROFILES["custom-qwen3-asr-1.7b"]!), missingSttSecrets(STT_PROFILES["custom-whisper-large-v3-turbo"]!)], [["SST_A_API_KEY"], ["STT_B_API_KEY"]]);
  Object.assign(process.env, { SST_A_API_KEY: "a", STT_B_API_KEY: "b" });
  const a = createSttFor("custom-qwen3-asr-1.7b") as InteractionsSTT;
  const b = createSttFor("custom-whisper-large-v3-turbo") as ListenSTT;
  eq("stt: STT-A profile → the STT-A gateway, auto-detect", [a instanceof InteractionsSTT, a.opts.baseUrl, a.opts.apiKey, a.opts.language], [true, STT_A_URL, "a", undefined]);
  eq("stt: STT-B profile → the STT-B gateway, auto-detect", [b instanceof ListenSTT, b.opts.baseUrl, b.opts.apiKey, b.opts.language], [true, STT_B_URL, "b", undefined]);
  delete process.env.LOCAL_API_KEY;
  eq("stt: local-mac-stt-b needs LOCAL_API_KEY", missingSttSecrets(STT_PROFILES["local-mac-stt-b"]!), ["LOCAL_API_KEY"]);
  process.env.LOCAL_API_KEY = "local";
  const mac = createSttFor("local-mac-stt-b") as ListenSTT;
  eq("stt: the local-mac profile → STT-B on the Mac with LOCAL_API_KEY, waking on its /health", [mac instanceof ListenSTT, mac.opts.baseUrl, mac.opts.apiKey, mac.waker.opts.url], [true, LOCAL_MAC_STT_URL, "local", `${LOCAL_MAC_STT_URL}/health`]);
  ok("stt: both wake on /health of their gateway", a.waker.opts.url === `${STT_A_URL}/health` && b.waker.opts.url === `${STT_B_URL}/health`);
  eq("stt: only STT-A asks for a keep-alive (an open STT-B socket keeps its GPU busy)", [a.waker.opts.keepAliveMs, b.waker.opts.keepAliveMs], [240_000, undefined]);
  ok("wake: wakerOf finds the STT's and the LLM's waker, and none on Deepgram", wakerOf(a) === a.waker && wakerOf(new OpenAiCompatLLM({ baseUrl: "http://x/v1", model: "m", wakeUrl: "http://x/health" })) !== undefined && wakerOf({}) === undefined);
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
}

// lesson_complete in both orders, against a fake run context. Default: text first, the tool waits
// for the words before it and returns nothing (no follow-up reply). toolFirst (Gemma): the tool is
// called first, returns an instruction (so LiveKit speaks the wrap-up on the same handle), and the
// lesson ends only when that handle is done and was not interrupted.
{
  const fakeRun = (interrupted: boolean) => {
    const doneCallbacks: ((h: { interrupted: boolean }) => void)[] = [];
    const ctx = {
      speechHandle: { interrupted, addDoneCallback: (cb: (h: { interrupted: boolean }) => void) => doneCallbacks.push(cb) },
      waitForPlayout: async () => undefined,
    };
    return { opts: { ctx, toolCallId: "call-1" } as never, finishSpeech: () => doneCallbacks.forEach((cb) => cb({ interrupted })) };
  };
  const events: string[] = [];
  const callbacks = { onComplete: () => events.push("complete"), onFinished: () => events.push("finished") };

  const textFirst = lessonCompleteTool(callbacks);
  const run1 = fakeRun(false);
  eq("lesson_complete (default): returns nothing, so no follow-up reply", await textFirst.execute({}, run1.opts), undefined);
  eq("lesson_complete (default): completes and finishes after the playout", events.splice(0), ["complete", "finished"]);
  ok("lesson_complete (default): asks for the call after the wrap-up", textFirst.description.includes("after your closing wrap-up"));

  const toolFirst = lessonCompleteTool(callbacks, { toolFirst: true });
  const run2 = fakeRun(false);
  const out = await toolFirst.execute({}, run2.opts);
  ok("lesson_complete (toolFirst): returns an instruction, so LiveKit speaks the wrap-up", typeof out === "string" && out.includes("wrap-up"));
  eq("lesson_complete (toolFirst): completes at once, the lesson does not end before the wrap-up", events.splice(0), ["complete"]);
  run2.finishSpeech();
  eq("lesson_complete (toolFirst): the lesson ends when the wrap-up is done", events.splice(0), ["finished"]);
  const run3 = fakeRun(true);
  await toolFirst.execute({}, run3.opts);
  run3.finishSpeech();
  eq("lesson_complete (toolFirst): a goodbye the learner talked over does not end the lesson", events.splice(0), ["complete"]);
  ok("lesson_complete (toolFirst): asks for the call before the wrap-up", toolFirst.description.includes("BEFORE you say your closing wrap-up"));

  eq("llm: only the Gemma profile ends a lesson tool-first", Object.entries(LLM_PROFILES).filter(([, p]) => p.endLessonToolFirst).map(([id]) => id), ["custom-gemma-4-12b"]);
  eq("llm: Claude keeps the default order", resolveLlmProfile("claude-sonnet-5-5").profile.endLessonToolFirst, undefined);
}

console.log(`checked ${checked} voice-worker properties`);
if (failures.length > 0) {
  console.error(`FAILED: ${failures.length}`);
  console.error(failures.join("\n---\n"));
  process.exit(1);
}
console.log("voice-worker request builder, ledger and turn plans: all properties hold");
// The STT stream's 48 kHz → 16 kHz resampler starts @livekit/rtc-node's native runtime, which keeps
// the event loop alive after every check has finished.
process.exit(0);

/**
 * An `llm.LLM` over any OpenAI Chat Completions endpoint (vLLM, SGLang, Ollama, OpenAI itself):
 * `POST {baseUrl}/chat/completions` with `stream: true`, read as SSE. The same structure as
 * `ClaudeLLM` — text and tool-call chunks into the queue, a usage chunk at the end, `retryable`
 * false after the first token, and the `onCompletion` / `maxTokens` options `agent.ts` uses.
 * docs/2026-12-02-livekit-own-llm-stt-tts-endpoints.md §1.3 (option B).
 *
 * The chat context goes out in LiveKit's own OpenAI format (`chatCtx.toProviderFormat("openai")`).
 * No cache markers: vLLM and SGLang cache prefixes on their own.
 */
import {
  APIConnectionError,
  APIStatusError,
  APITimeoutError,
  DEFAULT_API_CONNECT_OPTIONS,
  llm,
  type APIConnectOptions,
  type ChatContext,
  type ToolChoice,
  type ToolContextLike,
} from "@livekit/agents";
import type { ClaudeLLMOptions } from "./claude-llm.ts";

export interface OpenAiCompatLLMOptions extends Pick<ClaudeLLMOptions, "maxTokens" | "onCompletion"> {
  /** The API root, e.g. `http://gpu-box:8000/v1`; `/chat/completions` is appended. */
  baseUrl: string;
  model: string;
  /** Sent as `Authorization: Bearer`, or in `apiKeyHeader`; a local endpoint often needs none. */
  apiKey?: string;
  /** A header that carries the bare key instead of `Authorization: Bearer`, e.g. `x-api-key` (Google API Gateway). */
  apiKeyHeader?: string;
  /**
   * A URL to `GET` when the session starts (`prewarm`). An endpoint that scales to 0 answers 429
   * while its container starts (1–5 min) and 503 while the model loads; the wake-up repeats after
   * `Retry-After` until it gets another status, so the container is up before the learner's first turn.
   */
  wakeUrl?: string;
  /** How long the wake-up may take in all before it gives up. Default 10 min (a cold start took 329 s on 2026-12-05). */
  wakeLimitMs?: number;
  /**
   * `false`: the endpoint has no tool calling (vLLM without `--enable-auto-tool-choice` answers any
   * request with `tools` with HTTP 400), so requests go out without tools and the model never calls
   * one. The lesson then runs without saving words or `lesson_complete`; a chunked lesson still stops
   * at `maxRun`. Default `true`.
   */
  toolCalling?: boolean;
}

/** How long the wake-up keeps asking a starting endpoint before it gives up. */
const WAKE_LIMIT_MS = 10 * 60_000;
/**
 * The longest one wake-up `GET` may stay open. A starting gateway can hold the request open for
 * minutes instead of answering 429, so without this the limit above would not stop the wait.
 */
const WAKE_REQUEST_TIMEOUT_MS = 60_000;

function authHeaders({ apiKey, apiKeyHeader }: OpenAiCompatLLMOptions): Record<string, string> {
  if (!apiKey) return {};
  return apiKeyHeader ? { [apiKeyHeader]: apiKey } : { authorization: `Bearer ${apiKey}` };
}

/** Resolves after `ms`, or at once when `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

interface ToolCallDelta {
  index: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface ChatCompletionChunk {
  id?: string;
  choices?: { delta?: { content?: string | null; tool_calls?: ToolCallDelta[] } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | null;
}

export class OpenAiCompatLLM extends llm.LLM {
  readonly #opts: OpenAiCompatLLMOptions;

  constructor(opts: OpenAiCompatLLMOptions) {
    super();
    this.#opts = { ...opts, baseUrl: opts.baseUrl.replace(/\/+$/, "") };
  }

  label(): string {
    return "tutor.OpenAiCompatLLM";
  }

  override get model(): string {
    return this.#opts.model;
  }

  override get provider(): string {
    return "openai-compat";
  }

  /** The wake-up in flight, shared by `prewarm` and `wake()`, so the endpoint gets one at a time. */
  #wakeup: Promise<boolean> | undefined;

  /** How long `wake()` may take before it gives up; `undefined` when there is nothing to wake. */
  get wakeLimitMs(): number | undefined {
    return this.#opts.wakeUrl ? (this.#opts.wakeLimitMs ?? WAKE_LIMIT_MS) : undefined;
  }

  /**
   * Resolves `true` once `GET wakeUrl` answers 2xx, `false` if it gives up (time limit, another
   * status, abort). Started by the session's `prewarm`; the worker awaits the same promise before it
   * tells the phone the tutor is ready (`agent.ts`).
   */
  wake(signal?: AbortSignal): Promise<boolean> {
    if (!this.#opts.wakeUrl) return Promise.resolve(true);
    this.#wakeup ??= this.#wakeLoop(this.#opts.wakeUrl, signal ?? new AbortController().signal);
    return this.#wakeup;
  }

  protected override async _prewarmImpl(signal: AbortSignal): Promise<void> {
    await this.wake(signal);
  }

  /**
   * `GET wakeUrl` until it stops answering 429/503 (or a network error or a request with no answer);
   * logs how long it took. Each request and each wait stops at the limit, so the limit is a hard cap.
   */
  async #wakeLoop(wakeUrl: string, signal: AbortSignal): Promise<boolean> {
    const t0 = Date.now();
    const limitMs = this.wakeLimitMs ?? WAKE_LIMIT_MS;
    const leftMs = () => limitMs - (Date.now() - t0);
    const log = (message: string) => console.log(`[openai-compat ${this.#opts.model}] ${message}`);
    while (!signal.aborted) {
      if (leftMs() <= 0) {
        log(`still starting after ${Date.now() - t0}ms, wake-up gives up`);
        return false;
      }
      const timeoutMs = Math.min(WAKE_REQUEST_TIMEOUT_MS, leftMs());
      let waitS: number;
      try {
        const res = await fetch(wakeUrl, {
          headers: authHeaders(this.#opts),
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        });
        await res.body?.cancel();
        if (res.status !== 429 && res.status !== 503) {
          log(`wake-up HTTP ${res.status} after ${Date.now() - t0}ms`);
          return res.ok;
        }
        const header = res.headers.get("retry-after");
        waitS = header !== null && Number.isFinite(Number(header)) ? Number(header) : 30;
        log(`starting (${res.status}), asking again in ${waitS}s`);
      } catch (e) {
        if (signal.aborted) break;
        if (e instanceof Error && e.name === "TimeoutError") {
          waitS = 0;
          log(`wake-up request had no answer in ${timeoutMs}ms, asking again`);
        } else {
          waitS = 5;
          log(`wake-up request failed (${e instanceof Error ? e.message : String(e)}), asking again in ${waitS}s`);
        }
      }
      await sleep(Math.min(waitS * 1000, Math.max(0, leftMs())), signal);
    }
    return false;
  }

  chat({
    chatCtx,
    toolCtx: toolCtxInput,
    connOptions = DEFAULT_API_CONNECT_OPTIONS,
    toolChoice,
  }: {
    chatCtx: ChatContext;
    toolCtx?: ToolContextLike;
    connOptions?: APIConnectOptions;
    parallelToolCalls?: boolean;
    toolChoice?: ToolChoice;
    extraKwargs?: Record<string, unknown>;
  }): llm.LLMStream {
    const toolCtx = llm.toToolContext(toolCtxInput);
    const tools = toolCtx
      ? llm.sortedToolEntries(toolCtx).map(([name, tool]) => ({
          type: "function" as const,
          function: {
            name,
            description: tool.description ?? "",
            parameters: tool.parameters ? llm.toJsonSchema(tool.parameters, false) : { type: "object", properties: {} },
          },
        }))
      : [];
    const body: Record<string, unknown> = {
      model: this.#opts.model,
      stream: true,
      stream_options: { include_usage: true },
      ...(this.#opts.maxTokens ? { max_tokens: this.#opts.maxTokens } : {}),
    };
    if (tools.length > 0 && toolChoice !== "none" && this.#opts.toolCalling !== false) {
      body.tools = tools;
      if (toolChoice) body.tool_choice = toolChoice;
    }
    return new OpenAiCompatLLMStream(this, this.#opts, body, chatCtx, toolCtx, connOptions);
  }
}

class OpenAiCompatLLMStream extends llm.LLMStream {
  readonly #opts: OpenAiCompatLLMOptions;
  readonly #body: Record<string, unknown>;

  constructor(
    llmInst: OpenAiCompatLLM,
    opts: OpenAiCompatLLMOptions,
    body: Record<string, unknown>,
    chatCtx: ChatContext,
    toolCtx: llm.ToolContext | undefined,
    connOptions: APIConnectOptions,
  ) {
    super(llmInst, { chatCtx, toolCtx, connOptions });
    this.#opts = opts;
    this.#body = body;
  }

  protected override async run(): Promise<void> {
    let retryable = true;
    let requestId = "";
    let text = "";
    let usage: ChatCompletionChunk["usage"];
    // A tool call arrives in pieces keyed by `index`; it is complete only when the stream ends.
    const calls = new Map<number, { id: string; name: string; args: string }>();

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.connOptions.timeoutMs);
    try {
      const messages = await this.chatCtx.toProviderFormat("openai", false);
      const res = await fetch(`${this.#opts.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...authHeaders(this.#opts),
        },
        body: JSON.stringify({ ...this.#body, messages }),
        signal: AbortSignal.any([this.abortController.signal, timeout.signal]),
      });
      // The timeout covers the wait for the first byte, not a long reply.
      clearTimeout(timer);
      if (!res.ok || !res.body) {
        const detail = await res.text().catch(() => "");
        throw new APIStatusError({
          message: `OpenAiCompatLLM: HTTP ${res.status} ${detail.slice(0, 300)}`,
          options: { statusCode: res.status, body: { detail }, retryable: res.status === 429 || res.status >= 500 },
        });
      }

      let buffer = "";
      const decoder = new TextDecoder();
      for await (const bytes of res.body) {
        buffer += decoder.decode(bytes, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") continue;
          const chunk = JSON.parse(data) as ChatCompletionChunk;
          requestId ||= chunk.id ?? "";
          if (chunk.usage) usage = chunk.usage;
          const delta = chunk.choices?.[0]?.delta;
          if (delta?.content) {
            text += delta.content;
            this.queue.put({ id: requestId, delta: { role: "assistant", content: delta.content } });
            retryable = false;
          }
          for (const tc of delta?.tool_calls ?? []) {
            const call = calls.get(tc.index) ?? { id: "", name: "", args: "" };
            call.id ||= tc.id ?? "";
            call.name ||= tc.function?.name ?? "";
            call.args += tc.function?.arguments ?? "";
            calls.set(tc.index, call);
          }
        }
      }

      if (calls.size > 0) {
        this.queue.put({
          id: requestId,
          delta: {
            role: "assistant",
            toolCalls: [...calls.values()].map((c) => llm.FunctionCall.create({ callId: c.id, name: c.name, args: c.args })),
          },
        });
      }
      const promptTokens = usage?.prompt_tokens ?? 0;
      const completionTokens = usage?.completion_tokens ?? 0;
      this.queue.put({
        id: requestId,
        usage: {
          completionTokens,
          promptTokens,
          totalTokens: promptTokens + completionTokens,
          promptCachedTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
        },
      });
      this.#opts.onCompletion?.(requestId, text, { toolCalls: calls.size });
    } catch (e) {
      if (e instanceof APIStatusError) throw e;
      if (timeout.signal.aborted) throw new APITimeoutError({ message: "OpenAiCompatLLM: no response in time", options: { retryable } });
      throw new APIConnectionError({ message: e instanceof Error ? e.message : String(e), options: { retryable } });
    } finally {
      clearTimeout(timer);
    }
  }
}

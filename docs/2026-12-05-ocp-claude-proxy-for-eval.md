# The OCP Claude proxy for the LLM eval

Date: 2026-12-05. Status: decided and built (2026-12-05). The judge and the word jobs use the proxy; see section 6.

The question: can the eval (`packages/eval`) use the custom Claude endpoint
`https://ocp.kovalchuk.win/v1/chat/completions` instead of the Anthropic API, for the LLM judge and for the other
Claude calls? The key is `CLAUDE_OCP_KEY` in `packages/eval/.env` (gitignored), sent as `Authorization: Bearer`.

## 1. What the endpoint is

The proxy speaks the OpenAI Chat Completions format over Claude models. Its error text ("Run --model to pick a
different model") shows that it runs Claude Code behind the API, so the calls use a Claude subscription, not API credit.

All facts below are measured on 2026-12-05 with small requests (curl).

| Check | Result |
|---|---|
| Routes | `GET /v1/models` and `POST /v1/chat/completions`. `POST /v1/messages` (Anthropic format) returns 404. |
| Auth | `Authorization: Bearer <CLAUDE_OCP_KEY>`. No key: 403. |
| Models listed | Fable 5 / 5.1 / 5.2, Opus 5.5 / 5 / 4.8 / 4.7 / 4.6 / 4.5, Sonnet 5.5 / 5 / 4.6 / 4.5, Haiku 5.5 / 4.5. |
| Models that answer | `claude-opus-5-5`, `claude-opus-4-5`, `claude-sonnet-5-5`, `claude-sonnet-4-6`, `claude-haiku-4-5-20251001`. |
| Listed but fails | `claude-sonnet-4-5`: HTTP 500, `proxy_error`. The list is not proof that a model works. |
| System message | Respected. A "You are Bob, a pirate" system prompt gave a pirate reply. |
| Tools | With `tool_choice` auto: one test returned `tool_calls` with JSON `arguments`. A forced `tool_choice` gets HTTP 400: the proxy says it "cannot return tool_calls" because Claude Code runs its own tool loop. Treat tool calls as not supported. |
| JSON schema | `response_format: {type: "json_schema"}` works: the answer is the JSON object as text. |
| `max_tokens` | **Ignored.** `max_tokens: 10` still gave all of "1 … 100". |
| Streaming | **Not real.** `stream: true` sends the whole text in 1 chunk at the end (about 2 s). |
| Usage | **Always 0** (`prompt_tokens`, `completion_tokens`). |
| Stream errors | The error text comes first as a normal `content` chunk, then as an `error` event. |
| Latency | About 2-3 s for a short reply, for every model. |
| Parallel calls | 4 calls at once: all 200, about 2.1-2.8 s each. |

## 2. Use 1: the LLM judge (fits)

The judge needs a system prompt, one user message and a JSON answer. The proxy does all of that. A test call with
the judge model `claude-opus-5-5` gave valid `{"overall": 3, "note": "…"}` JSON in 4 s.

What changes in `packages/eval/src/core/evaluators.ts` (`llmJudge`):

1. Send the request to the proxy with `fetch`. No new dependency is needed.
   `POST {base}/chat/completions` with `{ model, max_tokens, messages: [{role: "system", content: system}, {role: "user", content: cached + "\n\n" + text}] }`.
2. Read `choices[0].message.content` and keep the existing zod `Verdict` parse.
3. Throw on a status other than 200 or on an `error` body. The judge already counts a failed call as "expected but
   not judged", so a proxy error makes the run exit 1 instead of a partial score.
4. Drop `cache_control`. The proxy has no prompt caching, and on a subscription caching saves no money.
5. Pick the transport from the env: when `CLAUDE_OCP_URL` and `CLAUDE_OCP_KEY` are set, use the proxy. Otherwise keep
   the Anthropic SDK. `cli.ts` must also load `packages/eval/.env`, and `run.ts` must accept either key for the judge.

About 20 lines. The check in `scripts/check.ts` can assert the request shape with a fake `fetch`.

## 3. Use 2: Claude Sonnet as a candidate (does not fit)

The suite runs `claude-sonnet-5-5` as a same-conditions baseline. Through the proxy, its numbers would be wrong:

- TTFT: the stream has 1 chunk at the end, so "first token" equals the total time.
- Output tokens: always 0.
- Output length: `max_tokens` is ignored, so a chunked lesson (cap 640 tokens) is not capped as in a real lesson.
- Latency: the proxy and Claude Code add their own time, which a lesson on the Anthropic API does not have.

Recommendation: do not run Sonnet through the proxy. Each example already holds what Sonnet answered in the real
lesson (the reference), and the ledger holds its real TTFT (`metadata.ttft_ms`, `metadata.output_tokens`). The report can
take Sonnet's performance row from the dataset. Run only custom models as candidates (for example
`pnpm eval tutor-turns --models custom-qwen3-32b`). Without `ANTHROPIC_API_KEY`, the Claude candidate is skipped
already (`missingFor`).

If a Sonnet quality-only run is wanted later, add an OpenAI-compatible LLM profile for the proxy and mark its TTFT and
token columns as not valid. I do not recommend it: it would put an eval-only profile into the worker's registry.

## 4. Other Claude calls

| Call | Where | Proxy? |
|---|---|---|
| LLM judge | `packages/eval/src/core/evaluators.ts` | Yes, section 2. |
| Sonnet candidate | `@tutor/llm` `ClaudeLLM` (Anthropic SDK, `/v1/messages`) | No, section 3. Setting `ANTHROPIC_BASE_URL` does not help: the proxy has no `/v1/messages`. |
| Dataset build, prompt sync, analyze | the skill, `sync:prompts` | No Claude call. Nothing to change. |
| Server jobs (word levels, word details) | `packages/server/src/llm.ts` (LangChain) | Yes, decided: section 6. With `ChatOpenAI` and a JSON-schema response format. The lexicon job (Message Batches) stays on the Anthropic API. |
| Voice lessons | the worker | No. Real streaming and real latency are needed in a lesson. |

## 5. Risks

- The proxy runs on a Claude subscription. Check that its terms allow this automated use. A full judge run is about
  37 calls per candidate.
- A model in the list can still fail (`claude-sonnet-4-5`). The judge model must be one that answers
  (`claude-opus-5-5` does).
- The judge prompt holds learner text (lesson words, learner turns). The proxy is one more place that sees it.

## 6. Decisions and what was built (2026-12-05)

The user decided: the judge uses the proxy; the Sonnet candidate does not; the other Claude calls use the
proxy, on Vercel and in the local CLI.

| Part | Change |
|---|---|
| Judge | `llmJudge` (`packages/eval/src/core/evaluators.ts`) calls the proxy with `fetch` when `CLAUDE_OCP_URL` and `CLAUDE_OCP_KEY` are set, else the Anthropic SDK. `cli.ts` reads `packages/eval/.env` first. `pnpm eval:check` tests the request, the verdict and a proxy error with a fake `fetch`. A real call with the tutor-turns rubric gave 5 scores in 3 s. |
| Word jobs | `getStructuredModel` (`packages/server/src/llm.ts`) gives `levels.ts` and `word-details.ts` a `ChatOpenAI` on the proxy with `method: "jsonSchema"` (the proxy refuses the forced tool choice that LangChain uses by default). Without the proxy env it is the same `ChatAnthropic` as before. A real call through `getStructuredModel` with the level prompt returned valid levels. |
| Health, scripts | `checkAnthropic` and `level:items` / `enrich:words` accept either route and print it (`ocp · claude-opus-4-5`). |
| Lexicon job | Unchanged. It uses the Anthropic Message Batches API, which the proxy does not have. |
| Env | `CLAUDE_OCP_URL` and `CLAUDE_OCP_KEY` in `packages/eval/.env` and `services/api/.env` (both gitignored), and documented in `services/api/.env.example`. |

**Vercel (2026-12-05):** `CLAUDE_OCP_URL` and `CLAUDE_OCP_KEY` are pushed to the `api` project, production
(`pnpm env:push:apply --target api`; the plan created only these 2 keys). The push script syncs only keys that
`services/api/.env.example` lists uncommented, so both are listed there. Production uses the proxy only after this
code is deployed; until then the deployed code ignores the 2 keys.

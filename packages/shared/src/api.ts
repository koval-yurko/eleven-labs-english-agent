/** The HTTP contract between any client and the API routes: the paths, the response bodies, and the error envelope.
 *  See ../docs/api.md. */
import type { ItemsQuery } from "./words/query";
import { serializeItemsQuery } from "./words/query";
import type { LessonDetail, LessonItem, LessonListItem, LessonSession } from "./lessons/types";
import type { TranscriptLine, TutorItem } from "./tutor/session";
import type { TutorProviderId, TutorUsage } from "./tutor/transport";
import type { CustomizationSchema, CustomizationValues } from "./tutor/customization";
import type { AddWordResult, ItemDetail, ItemFacet, ItemRow, LexiconLevel } from "./words/types";
import type {
  DebugReportKind,
  DebugReportRow,
  DebugReportScope,
  DebugReportSummary,
} from "./debug/report";

export const API_V2 = "/api/v2";

export const API_V2_ROUTES = {
  me: `${API_V2}/me`,
  agentVersions: `${API_V2}/agent-versions`,
  conversationToken: `${API_V2}/words-agent/token`,
  signedUrl: `${API_V2}/words-agent/signed-url`,
  realtimeToken: `${API_V2}/words-agent/openai-token`,
  vapiToken: `${API_V2}/words-agent/vapi-token`,
  livekitToken: `${API_V2}/words-agent/livekit-token`,
  vapiWebhook: `${API_V2}/vapi/webhook`,
  lessonSession: `${API_V2}/lessons/session`,
  lessons: `${API_V2}/lessons`,
  syncFlush: `${API_V2}/sync/flush`,
  items: `${API_V2}/lesson-items`,
  itemPopularity: `${API_V2}/lesson-items/popularity`,
  itemDelete: `${API_V2}/lesson-items/delete`,
  suggest: `${API_V2}/lexicon/suggest`,
  correct: `${API_V2}/lexicon/correct`,
  debugReports: `${API_V2}/debug-reports`,
  opsDebugReports: `${API_V2}/ops/debug-reports`,
} as const;

export function lessonPath(id: string): string {
  return `${API_V2}/lessons/${encodeURIComponent(id)}`;
}

export function lessonItemsPath(id: string): string {
  return `${lessonPath(id)}/items`;
}

export function itemPath(id: string): string {
  return `${API_V2_ROUTES.items}/${encodeURIComponent(id)}`;
}

export function itemsPath(query: ItemsQuery): string {
  const qs = serializeItemsQuery(query);
  return qs ? `${API_V2_ROUTES.items}?${qs}` : API_V2_ROUTES.items;
}

export const SUGGEST_MIN_PREFIX = 2;

export const SUGGEST_LIMIT = 8;

export const SUGGEST_BUCKET_PREFIX = 2;

export const SUGGEST_BUCKET_LIMIT = 2000;

export function suggestPath(prefix: string, limit: number = SUGGEST_LIMIT): string {
  return `${API_V2_ROUTES.suggest}?q=${encodeURIComponent(prefix)}&limit=${limit}`;
}

/** Typo-tolerant rows for an input the prefix search could not match (0022). */
export function fuzzySuggestPath(text: string, limit: number = SUGGEST_LIMIT): string {
  return `${suggestPath(text, limit)}&fuzzy=1`;
}

/** The spelling fix for one word, or `{ correction: null }` (0022). */
export function correctPath(text: string): string {
  return `${API_V2_ROUTES.correct}?q=${encodeURIComponent(text)}`;
}

/**
 * A typed word shorter than this is never searched fuzzily: below 4 characters nearly everything
 * is one slip from something.
 */
export const FUZZY_MIN_LENGTH = 4;

/**
 * The web client's SAME-ORIGIN paths. Since the services split these are served by tutor-web
 * itself, which forwards each to its bearer-authenticated `/api/v2` counterpart (a browser beacon
 * cannot attach a bearer header). docs/2026-10-10-services-split-hono-api.md §5.2.
 */
export const API_ROUTES = {
  signedUrl: "/api/words-agent/signed-url",
  lessonSession: "/api/lessons/session",
  health: "/api/health",
} as const;

export function signedUrlPath(version?: string): string {
  return version
    ? `${API_ROUTES.signedUrl}?version=${encodeURIComponent(version)}`
    : API_ROUTES.signedUrl;
}

/** The API's bearer-authenticated signed-URL route, which tutor-web's same-origin one forwards to. */
export function signedUrlV2Path(version?: string | null): string {
  return version
    ? `${API_V2_ROUTES.signedUrl}?version=${encodeURIComponent(version)}`
    : API_V2_ROUTES.signedUrl;
}

export function conversationTokenPath(version?: string): string {
  return version
    ? `${API_V2_ROUTES.conversationToken}?version=${encodeURIComponent(version)}`
    : API_V2_ROUTES.conversationToken;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
  };
}

export function isApiError(body: unknown): body is ApiErrorBody {
  if (typeof body !== "object" || body === null) return false;
  const err = (body as ApiErrorBody).error;
  return typeof err === "object" && err !== null && typeof err.message === "string";
}

export interface SignedUrlResponse {
  signedUrl: string;
  version: string;
  appEnv: string;
}

export function isSignedUrlResponse(body: unknown): body is SignedUrlResponse {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Partial<SignedUrlResponse>;
  return Boolean(b.signedUrl) && typeof b.signedUrl === "string" && typeof b.appEnv === "string";
}

export interface TutorSessionInput {
  lessonId: string;
  conversationId: string;
  agentVersion: string;
  lines: TranscriptLine[];
  usage?: TutorUsage;
}

export interface LessonSessionResponse {
  ok: true;
}

/**
 * What `POST /api/v2/debug-reports` answers with.
 *
 * **It returns the id, and that is not decoration.** The modal shows it, the learner quotes it, and
 * `pnpm report <id>` resolves it. Without one the only handle on a report is a timestamp.
 *
 * `stored: false` is the rate-limit answer, and it is a 200 on purpose — see the route. A cap that
 * errored would make the spool retry the report it just refused, forever.
 */
export interface DebugReportResponse {
  id: string | null;
  stored: boolean;
}

export function isDebugReportResponse(body: unknown): body is DebugReportResponse {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Partial<DebugReportResponse>;
  return (typeof b.id === "string" || b.id === null) && typeof b.stored === "boolean";
}

// ── /api/v2/ops/debug-reports — feedback-tracker's triage surface ──────────────────────────────
//
// **Cross-owner, by decision D10** (docs/2026-10-10-services-split-hono-api.md §6.1): any
// authenticated caller reads and triages EVERY learner's reports. Bearer-authenticated, no CORS —
// it is called server-to-server from feedback-tracker, never from a phone or a browser.

/** List filters. Every field optional; absent means "any". `scope` defaults to `"active"`. */
export interface OpsDebugReportQuery {
  kind?: DebugReportKind;
  provider?: string;
  errorCode?: string;
  status?: string;
  /** ISO date-time; rows created before it are excluded. */
  since?: string;
  scope?: DebugReportScope;
}

export function opsDebugReportsPath(query: OpsDebugReportQuery = {}): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (typeof value === "string" && value) params.set(key, value);
  }
  const qs = params.toString();
  return qs ? `${API_V2_ROUTES.opsDebugReports}?${qs}` : API_V2_ROUTES.opsDebugReports;
}

export function opsDebugReportPath(id: string): string {
  return `${API_V2_ROUTES.opsDebugReports}/${encodeURIComponent(id)}`;
}

export interface OpsDebugReportListResponse {
  reports: DebugReportSummary[];
  /** Filter values taken from the rows that exist, scoped like the list. */
  facets: { providers: string[]; errorCodes: string[]; statuses: string[] };
  /** Resolved reports still in the active list — what "Archive resolved" would archive. */
  resolvedActive: number;
}

/** The provider's own account of how a conversation ended, plus the two labels the page shows. */
export interface OpsVerdict {
  conversationId: string;
  status: string | null;
  durationSecs: number | null;
  reason: string | null;
  errorType: string | null;
  code: string | null;
  /** `dependency_error · code 1002`, or null when the provider recorded no error. */
  errorLabel: string | null;
  /** The account being out of credits — the one verdict that is not a bug in this repo. */
  isQuota: boolean;
}

export interface OpsDebugReportDetailResponse {
  report: DebugReportRow;
  /** The stored transcript for the report's conversation (joined on the report's owner), or null. */
  session: {
    transcript: TranscriptLine[];
    summary: string | null;
    duration_secs: number | null;
    created_at: string;
  } | null;
  links: {
    langsmith: string | null;
    /** The trace name to search for when no direct LangSmith URL could be resolved. */
    langsmithTraceName: string | null;
    console: { label: string; url: string } | null;
  };
  /** The prompt version the report names, resolved against the registry. */
  agent: { version: string; provider: string; agentId: string | null } | null;
  verdicts: OpsVerdict[];
  /**
   * The state diff, computed server-side so the client renders rather than re-derives it: snapshot
   * fields in reading order, the ones that changed between `live` and `atError`, and the lines the
   * diagnosis rules flag (shared with `pnpm report`).
   */
  diagnosis: {
    liveFields: string[];
    atErrorFields: string[];
    changed: string[];
    suspicious: string[];
  };
}

/**
 * Triage and archive in one PATCH. `resolution`: absent leaves it alone, `null` or `""` clears it —
 * the same rule as the operator page's form.
 */
export interface OpsDebugReportPatch {
  status?: string;
  resolution?: string | null;
  archived?: boolean;
}

export interface OpsDebugReportPatchResponse {
  ok: true;
}

export interface OpsArchiveResolvedResponse {
  archived: number;
}

export interface OpsDebugReportDeleteResponse {
  deleted: boolean;
}

export interface MeResponse {
  sub: string;
}

export function isMeResponse(body: unknown): body is MeResponse {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Partial<MeResponse>;
  return typeof b.sub === "string" && b.sub.length > 0;
}

export interface ConversationTokenResponse {
  token: string;
  conversationId: string;
  version: string;
  appEnv: string;
}

export function isConversationTokenResponse(body: unknown): body is ConversationTokenResponse {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Partial<ConversationTokenResponse>;
  return (
    typeof b.token === "string" &&
    b.token.length > 0 &&
    typeof b.conversationId === "string" &&
    b.conversationId.length > 0 &&
    typeof b.appEnv === "string" &&
    b.appEnv.length > 0
  );
}

export interface RealtimeTokenRequest {
  lessonId: string;
  items: TutorItem[];
  version?: string;
  /**
   * The learner's saved customization for `version`, by field key. The route validates it against
   * the version's schema (`resolveCustomization`); a version without a schema ignores it.
   */
  options?: CustomizationValues;
}

export type RealtimeTurnDetection =
  | {
      type: "semantic_vad";
      eagerness: "low" | "medium" | "high" | "auto";
    }
  | {
      type: "server_vad";
      silence_duration_ms: number;
      idle_timeout_ms?: number;
    };

export interface RealtimeAudioInput {
  transcription?: { model: string };
  turn_detection: RealtimeTurnDetection;
}

export interface RealtimeTokenResponse {
  clientSecret: string;
  conversationId: string;
  version: string;
  model: string;
  expiresAt: number;
  audioInput: RealtimeAudioInput;
}

export function isRealtimeTokenResponse(body: unknown): body is RealtimeTokenResponse {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Partial<RealtimeTokenResponse>;
  return (
    typeof b.clientSecret === "string" &&
    b.clientSecret.length > 0 &&
    typeof b.conversationId === "string" &&
    b.conversationId.length > 0 &&
    typeof b.version === "string" &&
    typeof b.model === "string"
    // `audioInput` is deliberately NOT required here. It is pacing, and a response without it
    // degrades to "no idle timeout" — a lesson that works and does not re-engage — whereas failing
    // the guard would refuse to start one at all. The adapter reads it defensively for the same
    // reason.
  );
}

/**
 * What the client sends to mint a Vapi call credential. Same shape as `RealtimeTokenRequest`, and
 * deliberately so: on every provider the words travel as DATA and the prompt stays on the server.
 */
export interface VapiTokenRequest {
  lessonId: string;
  items: TutorItem[];
  version?: string;
}

/**
 * What comes back.
 *
 * Vapi sits between the two providers we already had, and this shape is where that shows.
 * ElevenLabs returns a token bound to an agent the server provisioned; OpenAI returns an ephemeral
 * secret plus the WHOLE session config, because it has no remote object. Vapi returns a token AND
 * an assistant id — the assistant exists, `pnpm sync:agents` made it — plus the one piece of
 * per-lesson state that is not baked into it.
 */
export interface VapiTokenResponse {
  /**
   * A short-lived public-scope JWT, signed server-side and restricted to `assistantId`.
   *
   * Not the Vapi public API key. Both work in the SDK constructor, and the difference is what a
   * stolen one can do: the public key can start any assistant in the org for as long as it exists;
   * this expires and names one. Minted per lesson for the same reason the ElevenLabs conversation
   * token is.
   */
  token: string;
  /** The assistant `sync:agents` provisioned for this version, read from agents.lock.json. */
  assistantId: string;
  /**
   * The rendered word list, for `assistantOverrides.variableValues.items_list`.
   *
   * The counterpart of OpenAI's interpolated instructions: there the server builds the whole prompt,
   * here the prompt already sits on Vapi with `{{items_list}}` in it and only the value travels. The
   * CLIENT passes this through untouched — it never composes the string, so a shipped binary cannot
   * change what the lesson teaches, only fail to send it.
   */
  itemsList: string;
  /** The row key for `lesson_sessions`, minted by the server. */
  conversationId: string;
  version: string;
}

export function isVapiTokenResponse(body: unknown): body is VapiTokenResponse {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Partial<VapiTokenResponse>;
  return (
    typeof b.token === "string" &&
    b.token.length > 0 &&
    typeof b.assistantId === "string" &&
    b.assistantId.length > 0 &&
    typeof b.conversationId === "string" &&
    b.conversationId.length > 0 &&
    typeof b.version === "string" &&
    // `itemsList` is NOT required to be non-empty: a lesson with no words is a real state — a
    // learner can open one before adding any — and refusing to start it would be a worse failure
    // than a tutor that finds its list empty and says so.
    typeof b.itemsList === "string"
  );
}

/**
 * `POST /api/v2/words-agent/livekit-token` — what the phone needs to join the room the tutor will
 * be dispatched into.
 *
 * Four fields, and the lesson is in none of them. The prompt, the items, the turn plan and the
 * write-back grant travel as LiveKit **dispatch metadata**, which rides inside `token` as a
 * `roomConfig` claim and is read by the worker, not by the phone (research doc §1, §3.10). So
 * unlike the OpenAI and Vapi responses, there is nothing here for a client to pass along, get wrong
 * or be made to lie about — it connects to a room and the tutor is already configured.
 */
export interface LiveKitTokenResponse {
  /** The LiveKit server to connect to — `wss://…`, this deployment's project. */
  url: string;
  /** A join token for `roomName`, scoped to it, carrying the agent dispatch. */
  token: string;
  /**
   * Named after the conversation rather than the lesson: one room per session, so a second attempt
   * at the same lesson cannot land in a room whose previous tutor has not finished leaving.
   */
  roomName: string;
  /** The row key for `lesson_sessions`, minted by the server. */
  conversationId: string;
  version: string;
}

export function isLiveKitTokenResponse(body: unknown): body is LiveKitTokenResponse {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Partial<LiveKitTokenResponse>;
  return (
    typeof b.url === "string" &&
    b.url.length > 0 &&
    typeof b.token === "string" &&
    b.token.length > 0 &&
    typeof b.roomName === "string" &&
    b.roomName.length > 0 &&
    typeof b.conversationId === "string" &&
    b.conversationId.length > 0 &&
    typeof b.version === "string"
  );
}

export interface AgentVersionSummary {
  version: string;
  label: string;
  provider: TutorProviderId;
  /** The options this version lets the learner change. Absent = no "Customize" link. */
  customization?: CustomizationSchema;
}

export interface AgentVersionsResponse {
  versions: AgentVersionSummary[];
  defaultVersion: string;
}

export function isAgentVersionsResponse(body: unknown): body is AgentVersionsResponse {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Partial<AgentVersionsResponse>;
  return (
    Array.isArray(b.versions) && typeof b.defaultVersion === "string" && b.defaultVersion.length > 0
  );
}

export interface LessonDetailResponse {
  lesson: LessonDetail;
  sessions: LessonSession[];
  sessionCount: number;
}

export const MAX_LESSON_SESSIONS = 20;

export function isLessonDetailResponse(body: unknown): body is LessonDetailResponse {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Partial<LessonDetailResponse>;
  return (
    typeof b.lesson === "object" &&
    b.lesson !== null &&
    typeof b.lesson.id === "string" &&
    Array.isArray(b.lesson.itemsDetailed) &&
    Array.isArray(b.sessions) &&
    typeof b.sessionCount === "number"
  );
}

export interface LessonListResponse {
  lessons: LessonListItem[];
}

export function isLessonListResponse(body: unknown): body is LessonListResponse {
  if (typeof body !== "object" || body === null) return false;
  return Array.isArray((body as Partial<LessonListResponse>).lessons);
}

export interface LessonItemsResponse {
  items: LessonItem[];
}

export function isLessonItemsResponse(body: unknown): body is LessonItemsResponse {
  if (typeof body !== "object" || body === null) return false;
  return Array.isArray((body as Partial<LessonItemsResponse>).items);
}

export interface ItemsResponse {
  items: ItemRow[];
  facets: ItemFacet[];
}

export function isItemsResponse(body: unknown): body is ItemsResponse {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Partial<ItemsResponse>;
  return Array.isArray(b.items) && Array.isArray(b.facets);
}

export interface ItemDetailResponse {
  item: ItemDetail;
}

export function isItemDetailResponse(body: unknown): body is ItemDetailResponse {
  if (typeof body !== "object" || body === null) return false;
  const item = (body as Partial<ItemDetailResponse>).item;
  return typeof item === "object" && item !== null && typeof item.id === "string";
}

export interface AddWordRequest {
  text: string;
  /**
   * Store `text` exactly as typed. Without it the server fixes a misspelled single word and says so
   * in `correctedFrom`. Set by "Keep my spelling" (docs/2026-12-05-add-word-typo-correction.md).
   */
  keepSpelling?: boolean;
}

export type AddWordResponse = AddWordResult;

export function isAddWordResponse(body: unknown): body is AddWordResponse {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Partial<AddWordResponse>;
  return b.status === "added" || b.status === "already-present" || b.status === "empty";
}

export interface PopularityRequest {
  id: string;
}

export interface PopularityResponse {
  ok: boolean;
  popularity: number | null;
}

export interface DeleteWordRequest {
  id: string;
}

export interface DeleteWordResponse {
  ok: boolean;
}

export interface WordSuggestion {
  key: string;
  text: string;
  level: LexiconLevel | null;
  ru: string[];
  wordId: string | null;
  /** A typo-tolerant match ("Did you mean"), not a prefix match. Absent on prefix rows. */
  fuzzy?: boolean;
}

export interface SuggestResponse {
  suggestions: WordSuggestion[];
}

export function isSuggestResponse(body: unknown): body is SuggestResponse {
  if (typeof body !== "object" || body === null) return false;
  return Array.isArray((body as Partial<SuggestResponse>).suggestions);
}

export interface CorrectResponse {
  /** The word to store instead of what was typed; null to store it as typed. */
  correction: WordSuggestion | null;
}

export function isCorrectResponse(body: unknown): body is CorrectResponse {
  if (typeof body !== "object" || body === null || !("correction" in body)) return false;
  const c = (body as CorrectResponse).correction;
  return c === null || (typeof c === "object" && typeof c.text === "string");
}

export interface HealthCheck {
  ok: boolean;
  detail: string;
}

/**
 * What `/api/health` says about the SERVICE — never about the caller.
 *
 * Three states rather than a boolean, because a uniform aggregate makes a background-job dependency
 * page someone at 3am for something no learner can feel:
 *
 *  - `ok` — everything green.
 *  - `degraded` — every request-path dependency is up, but something a background job needs is not.
 *    Reported, and deliberately still a **200**: `words.level` and `words.details` are nullable
 *    forever and their jobs have no deadline (CLAUDE.md), so Anthropic being unreachable delays a
 *    backfill and stops nothing.
 *  - `down` — a dependency a learner's request needs is unreachable. This is the one worth waking
 *    up for, and the only one that answers 503.
 */
export type HealthStatus = "ok" | "degraded" | "down";

export interface HealthResponse {
  /** The probe's verdict. Monitors should read this, or the status code, and nothing else. */
  status: HealthStatus;
  /**
   * Whether the CALLER is signed in — reported for a human reading this in a browser, and
   * deliberately excluded from `status`. A monitor has no cookie, and a probe that reports "down"
   * because nobody is logged in is a probe that is always down.
   */
  auth: HealthCheck;
  supabase: HealthCheck;
  elevenlabs: HealthCheck;
  anthropic: HealthCheck;
}

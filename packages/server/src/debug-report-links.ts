import { Client } from "langsmith";

import { resolveVersion } from "./agent-registry";

/**
 * The links that make a report worth opening, rather than a JSON blob with better fonts.
 *
 * Every one of them is a DETERMINISTIC string built from a join key the report already carries —
 * nothing here fetches, and nothing here can fail. That matters because the page renders them for
 * a conversation that may never have connected, on a build whose version may since have been
 * retired: a link that is wrong is a dead end, but a link that throws takes the page with it.
 *
 * See docs/2026-09-09-mobile-debug-reports-and-feedback.md §12.3.
 */

/**
 * The LangSmith trace for a conversation — **looked up, not constructed.**
 *
 * This is the link that pays for the whole page: it turns "the tutor said something wrong" into the
 * actual model turn, with its usage and its tool calls, in two clicks.
 *
 * §12.3 assumed the URL was a deterministic string, and it is not. A LangSmith run lives at
 * `/o/<tenant>/projects/p/<project-uuid>/r/<run-uuid>` — three ids, none of which is derivable from
 * a conversation id. What IS deterministic is the run's NAME: `lib/langsmith-trace.ts` names every
 * root run `lesson <conversation_id>`, from both the webhook bridge and the client-side write. So
 * this searches on that name and asks the SDK for the run's own URL.
 *
 * That makes it a network call on a page render, which is why:
 *
 *  - it is **bounded by a timeout**. An operator page must not hang on LangSmith being slow, and a
 *    missing link is a far smaller loss than a page that never paints. Three round trips happen here
 *    — the project lookup, the run search and the URL — so the budget covers all of them.
 *  - it **swallows everything**. The same posture every other LangSmith call in this repo takes: an
 *    observability read must never be able to fail the thing it observes.
 *
 * Null when there is no key, no project, no matching run, or the lookup did not answer in time. The
 * caller then renders the trace name as copyable text, which is the manual version of the same
 * search.
 */
const LANGSMITH_LOOKUP_MS = 4000;
/** LangSmith keeps traces 400 days at most (extended retention); older lessons have none to find. */
const TRACE_LOOKBACK_MS = 400 * 24 * 60 * 60 * 1000;

export async function langsmithTraceUrl(conversationId: string): Promise<string | null> {
  const project = process.env.LANGSMITH_PROJECT?.trim();
  if (!project || !process.env.LANGSMITH_API_KEY?.trim()) return null;

  const lookup = async (): Promise<string | null> => {
    const client = new Client();
    // runs.query / runs.getURL replace listRuns / getRunUrl (POST /runs/query stops on 2027-01-31).
    // runs.query takes a project id, and looks back only 1 day unless min_start_time says otherwise.
    const { id: projectId } = await client.readProject({ projectName: project });
    for await (const run of client.runs.query({
      project_ids: [projectId],
      filter: `eq(name, "lesson ${conversationId}")`,
      is_root: true,
      min_start_time: new Date(Date.now() - TRACE_LOOKBACK_MS).toISOString(),
      selects: ["ID", "TRACE_ID"],
      page_size: 1,
    })) {
      if (!run.id || !run.trace_id) return null;
      const { url } = await client.runs.getURL(run.id, { project_id: projectId, trace_id: run.trace_id });
      return url ?? null;
    }
    return null;
  };

  try {
    return await Promise.race([
      lookup(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), LANGSMITH_LOOKUP_MS)),
    ]);
  } catch {
    // No key, no project, a network failure, or a lesson that was never traced. All of them mean
    // the same thing to this page: no link.
    return null;
  }
}

/** The search that finds it by hand, for when the lookup above cannot. */
export function langsmithTraceName(conversationId: string): string {
  return `lesson ${conversationId}`;
}

/**
 * The provider's own console, for the same conversation.
 *
 * One function rather than three call sites, so a report from a provider this deployment has never
 * seen renders no link instead of a broken one. OpenAI is deliberately absent and that absence is
 * itself information: the Realtime API has no per-call console page, which is exactly why the
 * client-side write is the only witness there (`docs/2026-08-22-openai-lesson-observability.md`).
 */
export function providerConsoleUrl(
  provider: string | null,
  conversationId: string,
): { label: string; url: string } | null {
  if (provider === "elevenlabs") {
    return {
      label: "ElevenLabs conversation",
      url: `https://elevenlabs.io/app/conversational-ai/history/${encodeURIComponent(conversationId)}`,
    };
  }
  if (provider === "vapi") {
    return {
      label: "Vapi call",
      url: `https://dashboard.vapi.ai/calls/${encodeURIComponent(conversationId)}`,
    };
  }
  /**
   * LiveKit is the one provider whose console link is NOT a deep link, and the honest version of
   * "we could not do better" is a link to the right project plus the room name to search for.
   *
   * Two reasons it stops there. A LiveKit session is not addressable by `conversationId`: the room
   * is `lesson-<conversationId>` (the token route's naming convention), but the dashboard keys its
   * session pages on its own session id, which nothing on our side ever sees. And the project id is
   * deployment configuration, not a constant — `LIVEKIT_URL` does not contain it, so it has to be
   * given. Unset, this returns null exactly as it did before, and the operator page simply shows no
   * link rather than a broken one.
   */
  if (provider === "livekit") {
    const project = process.env.LIVEKIT_PROJECT_ID?.trim();
    if (!project) return null;
    return {
      label: `LiveKit project (room lesson-${conversationId})`,
      url: `https://cloud.livekit.io/projects/${encodeURIComponent(project)}/sessions`,
    };
  }
  return null;
}

/**
 * What `agent_version` actually WAS at the time — resolved through the registry, not echoed.
 *
 * The version string alone says which prompt module was named; this says which agent OBJECT was
 * running and on which provider, which is the difference between "words-3.0" and a specific
 * ElevenLabs agent id you can paste into their console.
 *
 * `resolveVersion` returns null for a version this build has retired or never had. That is reported
 * rather than hidden: a report from a build running a version the server no longer offers is a
 * finding, and blanking the row would erase it.
 */
export function resolveReportAgent(
  version: string | null,
): { version: string; provider: string; agentId: string | null } | null {
  if (!version) return null;
  const resolved = resolveVersion(version);
  if (!resolved) return null;
  return { version: resolved.version, provider: resolved.provider, agentId: resolved.agentId };
}

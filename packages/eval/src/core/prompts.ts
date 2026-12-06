import type { Client } from "langsmith";

/**
 * Pinned prompts: an example names a Prompt Hub commit (`tutor-words-4-5:a59fc690`) instead of
 * carrying the prompt text. `pnpm sync:prompts` (packages/server) writes the commits; this reads them.
 */

interface ManifestNode {
  id?: string[];
  kwargs?: { template?: unknown; template_format?: unknown; variable_name?: unknown; prompt?: ManifestNode; messages?: ManifestNode[] };
}

/**
 * The system template of a pulled commit. Read as plain JSON, not with LangChain's loader: LangSmith
 * stores Python class ids that the JS loader rejects. Only the shape the sync pushes (a mustache
 * system message, then a `messages` placeholder) is accepted; anything else throws.
 */
export function systemTemplateOf(manifest: unknown): string {
  const [system, placeholder, ...rest] = (manifest as ManifestNode).kwargs?.messages ?? [];
  const template = system?.kwargs?.prompt?.kwargs?.template;
  if (
    system?.id?.at(-1) !== "SystemMessagePromptTemplate" ||
    typeof template !== "string" ||
    system.kwargs?.prompt?.kwargs?.template_format !== "mustache" ||
    placeholder?.id?.at(-1) !== "MessagesPlaceholder" ||
    placeholder.kwargs?.variable_name !== "messages" ||
    rest.length > 0
  ) {
    throw new Error("systemTemplateOf: not a pinned prompt (system message + messages placeholder)");
  }
  return template;
}

/**
 * Fill `{{name}}` variables as plain text. shortcut: no mustache sections or escaping; the synced
 * prompts use only plain variables (LangChain renders them unescaped, the same text).
 */
export function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (whole, name: string) => vars[name] ?? whole);
}

/** Reads each pinned commit once per run. */
export function pinnedPrompts(client: Client) {
  const cache = new Map<string, Promise<string>>();
  return {
    /** The system template of `name:hash`. */
    template(ref: string): Promise<string> {
      let found = cache.get(ref);
      if (!found) {
        found = client.pullPromptCommit(ref).then((c) => systemTemplateOf(c.manifest));
        cache.set(ref, found);
      }
      return found;
    },
    get size() {
      return cache.size;
    },
  };
}

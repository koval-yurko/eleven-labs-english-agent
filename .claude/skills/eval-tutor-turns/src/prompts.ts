import { systemTemplateOf } from "@tutor/eval/core/prompts";
import type { Client } from "langsmith";

/**
 * A prompt version as the Prompt Hub holds it (`pnpm sync:prompts` writes it from the repo's
 * registry). The skill reads the version's prompt and facts here, not from the server's code.
 */
export interface VersionPrompt {
  version: string;
  /** The latest commit, pinned: `tutor-words-4-5:a59fc690…`. */
  ref: string;
  template: string;
  /** Tag `livekit`: a version the LiveKit worker runs. */
  liveKit: boolean;
  /** Tag `auto-continue`: a chunked lesson (each reply capped, `lesson_complete` tool). */
  autoContinue: boolean;
}

/** The same name rule as `pnpm sync:prompts`: "words-4.5" → "tutor-words-4-5". */
export function promptName(version: string): string {
  return `tutor-${version.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

/** Each version read once; null when the Prompt Hub has no prompt for it. */
export function versionPrompts(client: Client) {
  const cache = new Map<string, Promise<VersionPrompt | null>>();
  return (version: string): Promise<VersionPrompt | null> => {
    let found = cache.get(version);
    if (!found) {
      found = (async () => {
        const name = promptName(version);
        if (!(await client.promptExists(name))) return null;
        const [prompt, commit] = await Promise.all([client.getPrompt(name), client.pullPromptCommit(name)]);
        const tags = prompt?.tags ?? [];
        return {
          version,
          ref: `${name}:${commit.commit_hash}`,
          template: systemTemplateOf(commit.manifest),
          liveKit: tags.includes("livekit"),
          autoContinue: tags.includes("auto-continue"),
        };
      })();
      cache.set(version, found);
    }
    return found;
  };
}

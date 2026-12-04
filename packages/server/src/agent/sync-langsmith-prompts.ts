// Push the tutor prompts (`./prompts/`) to the LangSmith Prompt Hub: one prompt per version, a new
// commit only when the version is new or its text changed. One way, like `sync:agents` for
// ElevenLabs: the repository is the source of truth, nobody edits these prompts in LangSmith.
// It knows nothing about who reads the prompts. docs/2026-12-04-llm-eval-design-v2.md §4.
//
// A prompt is the system prompt with `{{items_list}}` as a mustache variable (LangChain renders
// mustache unescaped: the same text as the token route's `replaceAll`), then a `messages`
// placeholder, so the LangSmith Playground can run it. Its tags carry the version's facts: the
// provider, and `auto-continue` for a chunked lesson. Each commit names the git commit it came from.
// It never deletes a prompt: a removed version stays, so whatever points at its commits still reads them.
//
// Usage: pnpm sync:prompts [--dry-run]   (`sync:prompts:plan` reads LangSmith and pushes nothing)
// Needs LANGSMITH_API_KEY (services/api/.env). Makes no LLM call.
import { execSync } from "node:child_process";
import { join } from "node:path";
import process from "node:process";
import dotenv from "dotenv";
import { ChatPromptTemplate, MessagesPlaceholder } from "@langchain/core/prompts";
import { Client } from "langsmith";

import { ENV_HOME } from "../../scripts/env-home.mjs";
import { effectiveConfig, PROMPT_VERSIONS, type PromptVersion } from "./prompts";

/** LangSmith prompt names allow lowercase letters, digits and "-": "words-4.5" → "tutor-words-4-5". */
function promptName(version: string): string {
  return `tutor-${version.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

function promptTags(version: PromptVersion): string[] {
  return ["tutor", effectiveConfig(version).provider, version.version, ...(version.autoContinue ? ["auto-continue"] : [])];
}

interface ManifestNode {
  id?: string[];
  kwargs?: { template?: unknown; template_format?: unknown; prompt?: ManifestNode; messages?: ManifestNode[] };
}

/** The system text of a pulled commit, read as plain JSON (LangSmith stores Python class ids the JS loader rejects). */
function systemTextOf(manifest: unknown): string | undefined {
  const system = (manifest as ManifestNode).kwargs?.messages?.[0];
  const template = system?.kwargs?.prompt?.kwargs?.template;
  return typeof template === "string" ? template : undefined;
}

function gitCommit(): string {
  try {
    const sha = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
    const dirty = execSync("git status --porcelain -- .", { encoding: "utf8", cwd: join(import.meta.dirname, "prompts") }).trim();
    return dirty ? `${sha} + uncommitted prompt changes` : sha;
  } catch {
    return "unknown";
  }
}

async function main() {
  for (const file of [".env.local", ".env"]) dotenv.config({ path: join(ENV_HOME, file), quiet: true });
  const dryRun = process.argv.includes("--dry-run");
  if (!process.env.LANGSMITH_API_KEY) {
    console.error("✗ LANGSMITH_API_KEY is not set (services/api/.env).");
    process.exit(1);
  }
  const client = new Client();
  const commit = gitCommit();
  console.log(`▶ sync:prompts${dryRun ? "  (dry run)" : ""}  ${PROMPT_VERSIONS.length} versions, repo ${commit}`);

  let pushed = 0;
  for (const version of PROMPT_VERSIONS) {
    const name = promptName(version.version);
    const text = effectiveConfig(version).prompt;
    const tags = promptTags(version);
    const existing = (await client.promptExists(name)) ? await client.getPrompt(name) : null;
    const latest = existing ? await client.pullPromptCommit(name) : null;
    const sameText = latest !== null && systemTextOf(latest.manifest) === text;
    // LangSmith adds the manifest's class name as a tag when it creates a prompt with a commit.
    const ownTags = existing?.tags.filter((tag) => tag !== "ChatPromptTemplate") ?? [];
    const sameTags = existing !== null && ownTags.sort().join() === [...tags].sort().join();

    if (sameText && sameTags) {
      console.log(`  = ${name.padEnd(18)} ${latest.commit_hash.slice(0, 8)}  unchanged`);
      continue;
    }
    const what = !existing ? "new" : !sameText ? "text changed" : "tags changed";
    if (dryRun) {
      console.log(`  + ${name.padEnd(18)} ${what}: would push`);
      continue;
    }
    if (sameText) {
      await client.updatePrompt(name, { tags });
      console.log(`  ~ ${name.padEnd(18)} tags updated`);
      continue;
    }
    const url = await client.pushPrompt(name, {
      object: ChatPromptTemplate.fromMessages([["system", text], new MessagesPlaceholder("messages")], { templateFormat: "mustache" }),
      description: `Tutor system prompt ${version.version}, from packages/server/src/agent/prompts/. Synced by pnpm sync:prompts; do not edit here.`,
      tags,
      commitDescription: `From repo commit ${commit}`,
    });
    pushed += 1;
    console.log(`  + ${name.padEnd(18)} ${what}: ${url}`);
  }
  console.log(dryRun ? "\nDry run: nothing pushed." : `\n✓ ${pushed} pushed`);
}

await main();

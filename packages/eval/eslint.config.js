// Flat ESLint config (ESLint 9) for @tutor/eval. docs/2026-12-04-llm-eval-design-v2.md §3.
// A run reads only LangSmith: no database code, no worker, no skill. Only a suite may use the LLM
// adapters (@tutor/llm, LiveKit); the core stays generic.
import js from "@eslint/js";
import tseslint from "typescript-eslint";

const EVERYWHERE = [
  { group: ["@tutor/server", "@tutor/server/*"], message: "@tutor/eval never reads the database: a dataset skill builds the dataset." },
  { group: ["voice-worker", "voice-worker/*", "**/services/**"], message: "Use @tutor/llm, not the worker." },
  { group: ["**/.claude/**"], message: "A skill imports @tutor/eval, never the other way round." },
];
const CORE_ONLY = [
  { group: ["@tutor/llm", "@tutor/llm/*", "@livekit/agents", "@livekit/agents/*"], message: "The core is generic: only a suite (src/suites/) may use the LLM adapters." },
  { group: ["**/suites/**"], message: "The core must not know any suite." },
];

export default tseslint.config(
  { ignores: ["**/node_modules/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    rules: {
      "no-undef": "off",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
      "no-restricted-imports": ["error", { patterns: EVERYWHERE }],
    },
  },
  {
    files: ["src/core/**/*.ts"],
    rules: { "no-restricted-imports": ["error", { patterns: [...EVERYWHERE, ...CORE_ONLY] }] },
  },
);

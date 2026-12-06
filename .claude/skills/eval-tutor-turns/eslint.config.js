// Flat ESLint config (ESLint 9) for the eval-tutor-turns skill. docs/2026-12-04-llm-eval-design-v2.md §7.
// The skill reads the database with its own client (src/db.ts) and never through the server; it
// builds and analyzes the dataset, and never runs the eval (that is @tutor/eval's job).
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/node_modules/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    rules: {
      "no-undef": "off",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            { group: ["@tutor/server", "@tutor/server/*"], message: "The skill reads the database with src/db.ts, not the server (decision 7)." },
            { group: ["voice-worker", "voice-worker/*", "@tutor/llm", "@tutor/llm/*", "@livekit/*"], message: "The skill builds datasets; the eval package runs them." },
          ],
        },
      ],
    },
  },
);

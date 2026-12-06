// Flat ESLint config (ESLint 9) for @tutor/llm — the LLM adapters the voice worker and the eval share.
// It must not import the worker, the server or the eval package: they depend on it.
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
            { group: ["voice-worker", "voice-worker/*", "**/services/**"], message: "@tutor/llm must not import the worker; the worker imports it." },
            { group: ["@tutor/server", "@tutor/server/*", "@tutor/eval", "@tutor/eval/*"], message: "@tutor/llm knows nothing about the server or the eval." },
          ],
        },
      ],
    },
  },
);

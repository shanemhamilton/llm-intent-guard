import js from "@eslint/js";
import ts from "typescript-eslint";
export default [
  { ignores: ["dist/**", "node_modules/**"] },
  js.configs.recommended,
  ...ts.configs.recommended,
  {
    files: ["**/*.mjs"],
    languageOptions: {
      globals: Object.fromEntries(
        [
          "AbortController",
          "AbortSignal",
          "setTimeout",
          "clearTimeout",
          "setImmediate",
          "performance",
          "console",
          "process",
          "Buffer",
          "URL",
          "TextEncoder",
          "queueMicrotask",
          "structuredClone",
        ].map((name) => [name, "readonly"]),
      ),
    },
  },
];

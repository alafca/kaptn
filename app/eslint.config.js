// Lint guardrails: catch mistakes, and stop functions from quietly growing into tangles.
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist", "dist-phone", "src-tauri", "e2e.mjs", "src/*.check.ts"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      // Branchy functions get split into named pieces (see docs/ARCHITECTURE.md).
      complexity: ["error", 12],
      // Messages from the daemon are loosely typed JSON; `any` there is deliberate.
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
);

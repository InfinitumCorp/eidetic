// Lint gate for the EIDETIC workspace: recommended JavaScript and TypeScript rules.
// Browser and Node globals are declared per area; the rules that flag deliberate code
// (control-character regexes, documented ts-nocheck in vendored browser modules) are
// disabled in place with a reason, not globally.
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["**/node_modules/**", "**/dist/**", "**/build/**", "**/coverage/**", "data/**", "docs/**", "deploy/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.node },
    },
  },
  {
    files: ["apps/*/public/**/*.js", "apps/*/src/**/*.js", "packages/analytics/vendor/**/*.js"],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },
  {
    files: ["**/*.js"],
    rules: {
      // Vendored browser modules carry a documented @ts-nocheck header (shared with repos that have checkJs).
      "@typescript-eslint/ban-ts-comment": "off",
    },
  },
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
);

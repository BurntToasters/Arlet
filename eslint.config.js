import tsPlugin from "@typescript-eslint/eslint-plugin";
import tsParser from "@typescript-eslint/parser";
import reactHooks from "eslint-plugin-react-hooks";

// The Node and browser names the scripts use. The E2E files are not typechecked,
// so no-undef is what catches a misspelled name before a long native run.
const SCRIPT_GLOBALS = Object.fromEntries(
  [
    "AbortController",
    "AbortSignal",
    "Buffer",
    "CustomEvent",
    "Response",
    "URL",
    "URLSearchParams",
    "__dirname",
    "__filename",
    "clearInterval",
    "clearTimeout",
    "console",
    "document",
    "fetch",
    "localStorage",
    "process",
    "setImmediate",
    "setInterval",
    "setTimeout",
    "window",
  ].map((name) => [name, "readonly"]),
);

export default [
  {
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        project: "./tsconfig.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      "@typescript-eslint": tsPlugin,
      // Preact's hooks share React's names and rules.
      "react-hooks": reactHooks,
    },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/consistent-type-assertions": [
        "warn",
        { assertionStyle: "as" },
      ],
      "@typescript-eslint/prefer-nullish-coalescing": "warn",
      "@typescript-eslint/prefer-optional-chain": "warn",
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-misused-promises": [
        "error",
        { checksVoidReturn: { arguments: false } },
      ],
    },
  },
  {
    // .cjs/.mjs carry most of the release tooling; without them listed
    // here those files were linted with no rules at all.
    files: ["scripts/**/*.{js,cjs,mjs,ts}"],
    languageOptions: {
      parser: tsParser,
    },
    plugins: {
      "@typescript-eslint": tsPlugin,
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    files: ["scripts/**/*.{js,cjs,mjs}"],
    languageOptions: {
      globals: SCRIPT_GLOBALS,
    },
    rules: {
      "no-dupe-keys": "error",
      "no-undef": "error",
      "no-unsafe-finally": "error",
    },
  },
  {
    ignores: ["dist/**", "node_modules/**", "src-tauri/**"],
  },
];

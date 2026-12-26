import js from "@eslint/js";
import globals from "globals";

export default [
  { ignores: [".tmp/"] },
  js.configs.recommended,
  { languageOptions: { globals: globals.node } },
];

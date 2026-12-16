import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "coverage/**",
      "node_modules/**",
      ".safetynet/**"
    ]
  },
  js.configs.recommended,
  ...tseslint.configs.recommended
);

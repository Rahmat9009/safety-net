import { createRequire } from "node:module";
import { URL } from "node:url";
import js from "@eslint/js";
import tseslint from "typescript-eslint";

const webRequire = createRequire(new URL("./apps/web/package.json", import.meta.url));
const reactHooks = webRequire("eslint-plugin-react-hooks");

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "apps/web/dist/**",
      "design-studies/**",
      "coverage/**",
      "node_modules/**",
      ".safetynet/**"
    ]
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["apps/web/src/**/*.{ts,tsx}"],
    plugins: {
      "react-hooks": reactHooks
    },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn"
    }
  }
);

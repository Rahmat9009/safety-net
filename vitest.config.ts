import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Integration tests start their own Node and Vitest processes; limit outer fan-out.
    maxWorkers: 4,
    include: [
      "tests/**/*.test.ts",
      "fixtures/**/*.test.ts",
      "packages/*/src/**/*.test.ts",
      "apps/*/src/**/*.test.ts",
      "apps/web/src/**/*.test.tsx"
    ],
    coverage: {
      provider: "v8",
      // Match the production roots scanned by Sonar; tests and fixtures still run normally.
      include: ["packages/*/src/**"],
      exclude: ["**/*.test.ts"],
      reporter: ["text", "lcov", "json-summary"],
      reportsDirectory: "coverage"
    }
  }
});

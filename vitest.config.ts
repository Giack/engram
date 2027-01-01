import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@engram/core": resolve(__dirname, "packages/core/src/index.ts"),
      "@engram-team/cli": resolve(__dirname, "packages/cli/src/index.ts"),
      "@": resolve(__dirname, "apps/web/src"),
    },
  },
  test: {
    pool: "forks",
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    include: ["packages/**/*.test.ts", "apps/**/*.test.ts", "tests/**/*.test.ts"],
  },
});

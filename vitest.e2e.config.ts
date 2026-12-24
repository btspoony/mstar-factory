import { defineConfig } from "vitest/config";

/**
 * Real-process e2e runs: a separate project over `*.e2e.ts`, a name the default `*.test.ts`
 * include never matches, so no package's `pnpm test` picks these files up.
 */
export default defineConfig({
  test: {
    name: "e2e",
    include: ["tests/e2e/**/*.e2e.ts"],
    // Packaging the desktop app on a cold build takes minutes.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    teardownTimeout: 20_000,
    fileParallelism: false,
  },
});

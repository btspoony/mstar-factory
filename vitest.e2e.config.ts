import { defineConfig } from "vitest/config";

/**
 * Real-process e2e runs: a separate project over `*.e2e.ts`, a name the default `*.test.ts`
 * include never matches, so no package's `pnpm test` picks these files up.
 */
export default defineConfig({
  test: {
    name: "e2e",
    include: ["tests/e2e/**/*.e2e.ts"],
    // A vite-node cold start is 1-3 s; the recovery file starts two Hubs and lands six cells.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Above fixtures/process.ts `STOP_GRACE_MS` (8 s) once per stopped Hub: hubs are reaped
    // sequentially, so two draining ones must still fit.
    teardownTimeout: 20_000,
    // Files share no port and no state dir, but the Node runtime install lease is one fixed
    // loopback port for the whole user: two files installing at once would refuse each other.
    fileParallelism: false,
  },
});

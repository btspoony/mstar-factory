import { defineConfig } from "vitest/config";

// The Node install lease is one loopback port for the whole user, so two hub test files that install
// at the same moment would refuse each other; files run one at a time instead.
export default defineConfig({
  test: {
    fileParallelism: false,
  },
});

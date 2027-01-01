import { defineConfig } from "vitest/config";

// Browser E2E only, run from the package folder by `test:e2e`. The unit tests
// keep their own configuration in ../vite.config.ts and start no browser.
export default defineConfig({
  test: {
    include: ["e2e/*.e2e.mjs"],
    environment: "node",
    globalSetup: "e2e/devServer.mjs",
    // A flaky test must fail: nothing here is retried.
    retry: 0,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 10_000, interval: 50 } },
  },
});

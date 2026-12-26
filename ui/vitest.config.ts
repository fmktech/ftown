import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  oxc: {
    jsx: {
      runtime: "automatic",
    },
  },
  // A test of the Skills window loads the engine of the bridge while it runs.
  server: { fs: { allow: [path.resolve(__dirname, "..")] } },
  test: {
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}"],
    // Node 25 and later define their own localStorage, without a file an empty one, and vitest then leaves out jsdom's.
    execArgv: ["--no-experimental-webstorage"],
    setupFiles: ["src/test-setup.ts"],
    // Only ends a test that hangs. The slowest test needs about 2 s on an idle machine and over 5 s, the default limit,
    // on a busy one, where the whole suite took ten times longer.
    testTimeout: 20_000,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@ftown/protocol": path.resolve(__dirname, "../bridge/src/protocol"),
      "@security": path.resolve(__dirname, "../bridge/src/security"),
      "@hpke/core": path.resolve(__dirname, "./node_modules/@hpke/core/esm/mod.js"),
      "@hpke/common": path.resolve(__dirname, "./node_modules/@hpke/common/esm/mod.js"),
      "zod": path.resolve(__dirname, "./node_modules/zod/index.js"),
      "centrifuge": path.resolve(__dirname, "./node_modules/centrifuge/build/index.mjs"),
      "commander": path.resolve(__dirname, "./node_modules/commander/esm.mjs"),
    },
  },
});

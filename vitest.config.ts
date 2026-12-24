import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

const src = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    // Test against source, not dist: no build step in the inner loop.
    alias: {
      "@venicode/venice": src("./packages/venice/src/index.ts"),
      "@venicode/core": src("./packages/core/src/index.ts"),
    },
  },
  esbuild: { jsx: "automatic" },
  test: {
    include: ["packages/*/test/**/*.test.{ts,tsx}"],
    environment: "node",
    setupFiles: [src("./vitest.setup.ts")],
  },
});

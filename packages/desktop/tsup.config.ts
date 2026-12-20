import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: { "main/index": "src/main/index.ts" },
    format: ["cjs"],
    outExtension: () => ({ js: ".cjs" }),
    target: "node22",
    clean: true,
    // Electron's CJS main cannot require our ESM packages, so they are
    // compiled into the bundle. Electron itself stays external.
    noExternal: [/^@veniceapp\//],
    external: ["electron"],
  },
  {
    entry: { "preload/index": "src/preload/index.ts" },
    format: ["cjs"],
    outExtension: () => ({ js: ".cjs" }),
    target: "node22",
    external: ["electron"],
  },
  {
    entry: { "renderer/app": "src/renderer/app.ts" },
    format: ["esm"],
    // index.html loads ./app.js; tsup would otherwise emit .mjs.
    outExtension: () => ({ js: ".js" }),
    target: "es2023",
    platform: "browser",
  },
]);

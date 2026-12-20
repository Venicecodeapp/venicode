import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/main.ts"],
  format: ["esm"],
  clean: true,
  target: "es2023",
  banner: {
    // The shebang, plus a `require` for the bundle.
    //
    // Some dependencies reached through MCP are still CommonJS and call
    // `require("child_process")` at load time. esbuild's shim looks for a
    // global `require`, which an ESM bundle does not have, so the binary died
    // on startup until this was defined. Caught by running the installed
    // command — never by the tests, which import source.
    js: [
      "#!/usr/bin/env node",
      'import { createRequire as __veniceappCreateRequire } from "node:module";',
      "const require = __veniceappCreateRequire(import.meta.url);",
    ].join("\n"),
  },
  // Bundle the workspace packages into the binary. A CLI that resolves its
  // own guts through node_modules breaks the moment it is linked or moved.
  noExternal: [/^@veniceapp\//],
});

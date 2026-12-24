import { describe, expect, it, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpHub, ToolRegistry, loadMcpConfig, mcpToolName, readMcpConfig, renderContent } from "../src/index.js";
import { Charter } from "../src/charter.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url));
const fixtureServer = { command: process.execPath, args: [FIXTURE] };

let open: McpHub[] = [];
afterEach(async () => {
  await Promise.all(open.map((h) => h.close()));
  open = [];
});

async function connect(servers: Record<string, { command: string; args?: string[]; env?: Record<string, string> }>) {
  const hub = await McpHub.connect({ servers }, { cwd: process.cwd(), timeoutMs: 15_000 });
  open.push(hub);
  return hub;
}

async function projectWith(config: unknown): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "venicode-mcp-"));
  await mkdir(join(cwd, ".venicode"), { recursive: true });
  await writeFile(
    join(cwd, ".venicode", "mcp.json"),
    typeof config === "string" ? config : JSON.stringify(config),
    "utf8",
  );
  return cwd;
}

describe("loadMcpConfig", () => {
  it("reads servers from .venicode/mcp.json", async () => {
    const cwd = await projectWith({ servers: { fs: { command: "npx", args: ["-y", "server"] } } });
    expect(await loadMcpConfig(cwd)).toEqual({
      servers: { fs: { command: "npx", args: ["-y", "server"] } },
    });
  });

  it("returns nothing when there is no config", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "venicode-mcp-"));
    expect(await loadMcpConfig(cwd)).toEqual({ servers: {} });
  });

  it("survives a corrupt config instead of failing the session", async () => {
    const cwd = await projectWith("{not json");
    expect(await loadMcpConfig(cwd)).toEqual({ servers: {} });
  });

  it("skips entries with no command", async () => {
    const cwd = await projectWith({ servers: { bad: { args: ["x"] }, good: { command: "ls" } } });
    const config = await loadMcpConfig(cwd);
    expect(Object.keys(config.servers)).toEqual(["good"]);
  });
});

describe("readMcpConfig", () => {
  it("says what is wrong with a file it cannot use", async () => {
    expect((await readMcpConfig(await projectWith("{ not json"))).problems[0]).toMatch(/^it is not valid JSON \(.+\), so none of its servers start$/);
    expect(await readMcpConfig(await projectWith({ mcpServers: {} }))).toEqual({ config: { servers: {} }, problems: ['it has no "servers" object, so nothing starts'] });
    expect(await readMcpConfig(await projectWith({ servers: [] }))).toMatchObject({ problems: ['it has no "servers" object, so nothing starts'] });
    expect(await readMcpConfig(await projectWith("null"))).toMatchObject({ config: { servers: {} }, problems: [expect.stringContaining('no "servers" object')] });
  });

  it("names the server it skips and keeps the others", async () => {
    const read = await readMcpConfig(await projectWith({ servers: { good: { command: "node" }, bad: { args: ["x"] }, worse: null } }));
    expect(Object.keys(read.config.servers)).toEqual(["good"]);
    expect(read.problems).toEqual(['server "bad" has no "command" and is skipped', 'server "worse" has no "command" and is skipped']);
  });

  it("has nothing to say about a file that is fine, or not there", async () => {
    expect((await readMcpConfig(await projectWith({ servers: { a: { command: "node" } } }))).problems).toEqual([]);
    expect(await readMcpConfig(await mkdtemp(join(tmpdir(), "venicode-mcp-")))).toEqual({ config: { servers: {} }, problems: [] });
  });
});

describe("mcpToolName", () => {
  it("namespaces the tool and keeps the name API-legal", () => {
    expect(mcpToolName("fs", "read_file")).toBe("mcp__fs__read_file");
    expect(mcpToolName("my server", "do:it")).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe("renderContent", () => {
  it("joins text parts and names the parts it cannot show", () => {
    expect(
      renderContent([
        { type: "text", text: "one" },
        { type: "image", mimeType: "image/png" },
        { type: "text", text: "two" },
      ]),
    ).toBe("one\n[image image/png]\ntwo");
    expect(renderContent(undefined)).toBe("");
  });
});

describe("McpHub against a real stdio server", () => {
  it("lists the server's tools under a namespaced name", async () => {
    const hub = await connect({ fixture: fixtureServer });

    expect(hub.errors).toEqual([]);
    const names = hub.tools().map((t) => t.name).sort();
    expect(names).toEqual(["mcp__fixture__echo", "mcp__fixture__explode", "mcp__fixture__secret"]);
  });

  it("calls a tool and returns its text", async () => {
    const hub = await connect({ fixture: fixtureServer });
    const echo = hub.tools().find((t) => t.name === "mcp__fixture__echo")!;

    const out = await echo.execute({ phrase: "ciao" }, { cwd: process.cwd(), readFiles: new Set() });
    expect(out).toBe("echo: ciao");
  });

  it("turns a server-side error into tool feedback, not a crash", async () => {
    const hub = await connect({ fixture: fixtureServer });
    const explode = hub.tools().find((t) => t.name === "mcp__fixture__explode")!;

    await expect(
      explode.execute({}, { cwd: process.cwd(), readFiles: new Set() }),
    ).rejects.toThrow(/boom/);
  });

  it("does not hand the agent's own environment to the server", async () => {
    process.env.VENICE_API_KEY = "sk-must-not-leak";
    try {
      const hub = await connect({ fixture: fixtureServer });
      const secret = hub.tools().find((t) => t.name === "mcp__fixture__secret")!;
      const out = await secret.execute({}, { cwd: process.cwd(), readFiles: new Set() });
      expect(out).toContain("(unset)");
      expect(out).not.toContain("sk-must-not-leak");
    } finally {
      delete process.env.VENICE_API_KEY;
    }
  });

  it("passes the server's own schema through to the model", async () => {
    const hub = await connect({ fixture: fixtureServer });
    const registry = new ToolRegistry(hub.tools());
    const def = registry.definitions().find((d) => d.function.name === "mcp__fixture__echo")!;

    const params = def.function.parameters as { properties?: Record<string, unknown> };
    expect(params.properties).toHaveProperty("phrase");
  });

  it("reports a server that will not start without taking the session down", async () => {
    const hub = await connect({
      broken: { command: "definitely-not-a-real-binary-xyz" },
      fixture: fixtureServer,
    });

    expect(hub.errors.map((e) => e.server)).toEqual(["broken"]);
    expect(hub.tools().length).toBe(3); // the working server still came up
  });

  it("gives MCP tools no standing permission", async () => {
    const hub = await connect({ fixture: fixtureServer });
    const charter = new Charter();

    for (const tool of hub.tools()) {
      expect(charter.decide(tool.name, "")).toBe("ask");
      // They mutate as far as the agent is concerned, so they never run in parallel.
      expect(tool.mutates).toBe(true);
    }
  });
});

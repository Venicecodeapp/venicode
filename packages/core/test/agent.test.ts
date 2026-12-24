import { describe, it, expect, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Agent, Charter, estimateTokens } from "../src/index.js";
import type { AgentEvent } from "../src/agent.js";
import { tempProject, scriptedClient, says, callsTools } from "./helpers.js";

const approveAll = async () => true;

describe("agent loop", () => {
  it("answers without tools and stops", async () => {
    const cwd = await tempProject();
    const { client } = scriptedClient([says("Nothing to do.")]);
    const result = await new Agent({ client, model: "m", cwd }).run("hi");

    expect(result.reason).toBe("stop");
    expect(result.turns).toBe(1);
    expect(result.finalText).toBe("Nothing to do.");
  });

  it("runs a tool, feeds the result back, and finishes", async () => {
    const cwd = await tempProject({ "a.txt": "hello world" });
    const { client, requests } = scriptedClient([
      callsTools([{ name: "read", args: { path: "a.txt" } }]),
      says("The file says hello world."),
    ]);

    const result = await new Agent({ client, model: "m", cwd, approve: approveAll }).run("read a.txt");

    expect(result.turns).toBe(2);
    expect(result.finalText).toContain("hello world");

    // The second request must carry the tool result back to the model.
    const second = requests[1] as { messages: Array<{ role: string; content?: string }> };
    const toolMsg = second.messages.find((m) => m.role === "tool");
    expect(toolMsg?.content).toContain("hello world");
  });

  it("actually edits the file on disk", async () => {
    const cwd = await tempProject({ "a.ts": "const x = 1;\n" });
    const { client } = scriptedClient([
      callsTools([{ name: "read", args: { path: "a.ts" } }]),
      callsTools([{ name: "edit", args: { path: "a.ts", old_string: "const x = 1;", new_string: "const x = 2;" } }]),
      says("Done."),
    ]);

    await new Agent({ client, model: "m", cwd, approve: approveAll }).run("change x to 2");
    expect(await readFile(join(cwd, "a.ts"), "utf8")).toBe("const x = 2;\n");
  });

  it("sends the tool definitions on every request", async () => {
    const cwd = await tempProject();
    const { client, requests } = scriptedClient([says("ok")]);
    await new Agent({ client, model: "m", cwd }).run("hi");
    const body = requests[0] as { tools: Array<{ function: { name: string } }> };
    expect(body.tools.map((t) => t.function.name).sort()).toEqual(
      ["bash", "edit", "explore", "fetch", "glob", "grep", "notebook", "process", "read", "search", "todo", "write"],
    );
  });
});

describe("errors are fed back, not thrown", () => {
  it("returns a message when the model invents a tool", async () => {
    const cwd = await tempProject();
    const { client, requests } = scriptedClient([
      callsTools([{ name: "teleport", args: {} }]),
      says("Sorry."),
    ]);
    await new Agent({ client, model: "m", cwd, approve: approveAll }).run("go");
    const second = requests[1] as { messages: Array<{ role: string; content?: string }> };
    expect(second.messages.find((m) => m.role === "tool")?.content).toContain("no such tool");
  });

  it("returns a message when arguments are not valid JSON", async () => {
    const cwd = await tempProject();
    const { client, requests } = scriptedClient([
      callsTools([{ name: "read", args: '{"path": broken' }]),
      says("Retrying."),
    ]);
    await new Agent({ client, model: "m", cwd, approve: approveAll }).run("go");
    const second = requests[1] as { messages: Array<{ role: string; content?: string }> };
    expect(second.messages.find((m) => m.role === "tool")?.content).toContain("not valid JSON");
  });

  it("returns a schema error when a required argument is missing", async () => {
    const cwd = await tempProject();
    const { client, requests } = scriptedClient([
      callsTools([{ name: "read", args: {} }]),
      says("Retrying."),
    ]);
    await new Agent({ client, model: "m", cwd, approve: approveAll }).run("go");
    const second = requests[1] as { messages: Array<{ role: string; content?: string }> };
    expect(second.messages.find((m) => m.role === "tool")?.content).toContain("invalid arguments");
  });

  it("recovers from a failed tool call on the next turn", async () => {
    const cwd = await tempProject({ "real.ts": "x" });
    const { client } = scriptedClient([
      callsTools([{ name: "read", args: { path: "imaginary.ts" } }]),
      callsTools([{ name: "read", args: { path: "real.ts" } }]),
      says("Found it."),
    ]);
    const result = await new Agent({ client, model: "m", cwd, approve: approveAll }).run("find it");
    expect(result.reason).toBe("stop");
    expect(result.finalText).toBe("Found it.");
  });
});

describe("permissions", () => {
  it("does not execute a denied call", async () => {
    const cwd = await tempProject({ ".env": "SECRET=hunter2" });
    const { client, requests } = scriptedClient([
      callsTools([{ name: "read", args: { path: ".env" } }]),
      says("Understood."),
    ]);

    await new Agent({ client, model: "m", cwd, approve: approveAll }).run("read the env");

    const second = requests[1] as { messages: Array<{ role: string; content?: string }> };
    const toolMsg = second.messages.find((m) => m.role === "tool");
    expect(toolMsg?.content).toContain("permanently denied");
    expect(toolMsg?.content).not.toContain("hunter2");
  });

  it("asks before a write and refuses when the user says no", async () => {
    const cwd = await tempProject({ "a.ts": "original" });
    const approve = vi.fn(async () => false);
    const { client } = scriptedClient([
      callsTools([{ name: "write", args: { path: "a.ts", content: "overwritten" } }]),
      says("Left it alone."),
    ]);

    await new Agent({ client, model: "m", cwd, approve }).run("overwrite it");

    expect(approve).toHaveBeenCalledOnce();
    expect(await readFile(join(cwd, "a.ts"), "utf8")).toBe("original");
  });

  it("refuses everything that needs approval when no approver is wired", async () => {
    const cwd = await tempProject({ "a.ts": "original" });
    const { client } = scriptedClient([
      callsTools([{ name: "write", args: { path: "a.ts", content: "x" } }]),
      says("ok"),
    ]);
    await new Agent({ client, model: "m", cwd }).run("write");
    expect(await readFile(join(cwd, "a.ts"), "utf8")).toBe("original");
  });

  it("shows the user the real command before approving a shell call", async () => {
    const cwd = await tempProject();
    const seen: string[] = [];
    const { client } = scriptedClient([
      callsTools([{ name: "bash", args: { command: "rm -rf build" } }]),
      says("done"),
    ]);
    await new Agent({
      client, model: "m", cwd,
      approve: async (req) => { seen.push(`${req.tool}:${req.target}`); return true; },
    }).run("clean");
    expect(seen).toEqual(["bash:rm -rf build"]);
  });
});

describe("loop safety", () => {
  it("stops at maxTurns instead of looping forever", async () => {
    const cwd = await tempProject({ "a.txt": "x" });
    const script = Array.from({ length: 10 }, () => callsTools([{ name: "read", args: { path: "a.txt" } }]));
    const { client } = scriptedClient(script);

    const result = await new Agent({ client, model: "m", cwd, maxTurns: 3, approve: approveAll }).run("loop");
    expect(result.reason).toBe("max-turns");
    expect(result.turns).toBe(3);
  });

  it("stops before the first request when already aborted", async () => {
    const cwd = await tempProject();
    const controller = new AbortController();
    controller.abort();
    const { client, requests } = scriptedClient([says("never")]);
    const result = await new Agent({ client, model: "m", cwd, signal: controller.signal }).run("x");
    expect(result.reason).toBe("aborted");
    expect(requests).toHaveLength(0);
  });

  it("returns tool results in the order the model asked for them", async () => {
    const cwd = await tempProject({ "a.txt": "AAA", "b.txt": "BBB" });
    const { client, requests } = scriptedClient([
      callsTools([
        { name: "read", args: { path: "a.txt" }, id: "c1" },
        { name: "read", args: { path: "b.txt" }, id: "c2" },
      ]),
      says("done"),
    ]);
    await new Agent({ client, model: "m", cwd, approve: approveAll }).run("read both");

    const second = requests[1] as { messages: Array<{ role: string; tool_call_id?: string }> };
    const ids = second.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
    expect(ids).toEqual(["c1", "c2"]);
  });
});

describe("events", () => {
  it("reports the work as it happens", async () => {
    const cwd = await tempProject({ "a.txt": "x" });
    const events: AgentEvent[] = [];
    const { client } = scriptedClient([
      callsTools([{ name: "read", args: { path: "a.txt" } }], "Looking."),
      says("Done."),
    ]);

    await new Agent({
      client, model: "m", cwd, approve: approveAll,
      onEvent: (e) => events.push(e),
    }).run("read it");

    const types = events.map((e) => e.type);
    expect(types).toContain("turn");
    expect(types).toContain("text");
    expect(types).toContain("tool-start");
    expect(types).toContain("tool-end");
    expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
  });
});

describe("project instructions", () => {
  it("puts AGENTS.md into the system prompt", async () => {
    const cwd = await tempProject({ "AGENTS.md": "Always use tabs, never spaces." });
    const { client, requests } = scriptedClient([says("ok")]);
    await new Agent({ client, model: "m", cwd }).run("hi");
    const body = requests[0] as { messages: Array<{ role: string; content: string }> };
    expect(body.messages[0]!.content).toContain("Always use tabs");
  });

  it("falls back to CLAUDE.md for existing projects", async () => {
    const cwd = await tempProject({ "CLAUDE.md": "House rule: no any." });
    const { client, requests } = scriptedClient([says("ok")]);
    await new Agent({ client, model: "m", cwd }).run("hi");
    const body = requests[0] as { messages: Array<{ role: string; content: string }> };
    expect(body.messages[0]!.content).toContain("House rule: no any.");
  });
});

describe("agent compaction (ledger)", () => {
  it("does nothing without a context limit", async () => {
    const cwd = await tempProject();
    const { client } = scriptedClient([says("done")]);
    const events: AgentEvent[] = [];
    await new Agent({ client, model: "m", cwd, onEvent: (e) => events.push(e) }).run("x".repeat(20_000));

    expect(events.some((e) => e.type === "ledger")).toBe(false);
  });

  it("folds the older conversation away and says so", async () => {
    const cwd = await tempProject();
    // Turn 1 fills the window; turn 2 triggers compaction, so the scripted
    // responses are: answer, summary (asked for by compact), answer.
    const { client, requests } = scriptedClient([
      says("y".repeat(9000)),
      says("SUMMARY OF EARLIER"),
      says("done"),
    ]);
    const events: AgentEvent[] = [];
    const agent = new Agent({
      client,
      model: "m",
      cwd,
      contextLimit: 1000,
      ledger: { keepRecent: 2 },
      onEvent: (e) => events.push(e),
    });

    await agent.run("x".repeat(4000));
    await agent.run("and now?");

    const ledger = events.find((e) => e.type === "ledger");
    expect(ledger).toBeDefined();
    expect(ledger).toMatchObject({ type: "ledger" });
    if (ledger?.type === "ledger") {
      expect(ledger.after).toBeLessThan(ledger.before);
      expect(ledger.summarised).toBeGreaterThan(0);
    }

    // The full record is untouched; only what goes upstream shrank.
    expect(agent.messages.length).toBeGreaterThan(3);
    const last = requests.at(-1) as { messages: Array<{ content?: string }> };
    expect(last.messages.length).toBeLessThan(agent.messages.length);
    expect(last.messages.some((m) => m.content?.includes("SUMMARY OF EARLIER"))).toBe(true);
    expect(agent.wireTokens).toBeLessThan(estimateTokens(agent.messages));
  });
});

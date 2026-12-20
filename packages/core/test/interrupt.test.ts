/**
 * Runs that stop half way. A process killed mid-tool, a Ctrl-C while a
 * question is open, a queue of writes when the user says stop: each used to
 * leave either a stuck agent or a ridotto the provider would never accept again.
 */
import { describe, it, expect } from "vitest";
import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Message } from "@veniceapp/venice";
import { Agent } from "../src/agent.js";
import { Daybook } from "../src/daybook.js";
import { INTERRUPTED, repairExchanges, unansweredCalls } from "../src/exchanges.js";
import { ToolRegistry, DEFAULT_TOOLS, bashTool } from "../src/tools/registry.js";
import { callsTools, ctxFor, says, scriptedClient, tempProject } from "./helpers.js";

const asks = (...ids: string[]): Message => ({
  role: "assistant",
  content: null,
  tool_calls: ids.map((id) => ({ id, type: "function" as const, function: { name: "read", arguments: "{}" } })),
});
const reply = (id: string): Message => ({ role: "tool", tool_call_id: id, content: "ok" });

/** Every request must have all its replies, directly after it. */
function legal(messages: Array<Record<string, unknown>>): boolean {
  const open = new Set<string>();
  for (const m of messages) {
    if (m.role === "tool") {
      if (!open.delete(String(m.tool_call_id))) return false;
      continue;
    }
    if (open.size > 0) return false;
    for (const c of (m.tool_calls as Array<{ id: string }> | undefined) ?? []) open.add(c.id);
  }
  return open.size === 0;
}

describe("mending a broken record", () => {
  it("finds the calls the last request never got answers for", () => {
    expect(unansweredCalls([{ role: "user", content: "x" }, asks("a", "b"), reply("a")])).toEqual(["b"]);
    expect(unansweredCalls([asks("a"), reply("a"), { role: "assistant", content: "done" }])).toEqual([]);
  });

  it("fills a missing reply in place and drops a stray one", () => {
    const fixed = repairExchanges([
      { role: "user", content: "x" },
      asks("a", "b"),
      reply("a"),
      { role: "user", content: "again" },
      reply("zzz"),
    ]);
    expect(fixed.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool", "user"]);
    expect(fixed[3]).toMatchObject({ tool_call_id: "b", content: INTERRUPTED });
  });
});

describe("resuming a ridotto that was killed mid-tool", () => {
  it("can be continued, and the record on disk is mended too", async () => {
    const cwd = await tempProject();
    const daybook = await Daybook.create(cwd, { model: "m", tier: "private", cwd, title: "t" } as never);
    await daybook.append({ role: "system", content: "s" });
    await daybook.append({ role: "user", content: "read two files" });
    await daybook.append(asks("call_a", "call_b"));
    await daybook.append(reply("call_a"));
    await daybook.flush();

    const reopened = await Daybook.open(cwd, daybook.id);
    const { client, requests } = scriptedClient([says("carrying on")]);
    const agent = new Agent({ client, model: "m", cwd, daybook: reopened });
    await agent.run("go on");

    const sent = (requests[0] as { messages: Array<Record<string, unknown>> }).messages;
    expect(legal(sent)).toBe(true);
    expect(unansweredCalls(reopened.messages)).toEqual([]);

    const again = await Daybook.open(cwd, daybook.id);
    expect(legal(again.messages as unknown as Array<Record<string, unknown>>)).toBe(true);
  });
});

describe("Ctrl-C", () => {
  it("counts as no while a question is open, instead of waiting forever", async () => {
    const cwd = await tempProject();
    const controller = new AbortController();
    const { client } = scriptedClient([callsTools([{ name: "write", args: { path: "a.txt", content: "x" } }])]);
    const agent = new Agent({
      client, model: "m", cwd,
      registry: new ToolRegistry(DEFAULT_TOOLS),
      approve: () => {
        setTimeout(() => controller.abort(), 10);
        return new Promise<boolean>(() => {}); // the user never answers
      },
    });
    const result = await agent.run("write it", { signal: controller.signal });
    expect(result.reason).toBe("aborted");
    await expect(stat(join(cwd, "a.txt"))).rejects.toThrow();
    expect(legal(agent.messages as unknown as Array<Record<string, unknown>>)).toBe(true);
  });

  it("stops the queue of writes, not only the one running", async () => {
    const cwd = await tempProject();
    const controller = new AbortController();
    const { client } = scriptedClient([
      callsTools([
        { name: "write", args: { path: "one.txt", content: "1" }, id: "w1" },
        { name: "write", args: { path: "two.txt", content: "2" }, id: "w2" },
        { name: "write", args: { path: "three.txt", content: "3" }, id: "w3" },
      ]),
    ]);
    const agent = new Agent({
      client, model: "m", cwd,
      registry: new ToolRegistry(DEFAULT_TOOLS),
      approve: async () => {
        controller.abort(); // stop pressed during the first write's approval... after saying yes
        return true;
      },
    });
    await agent.run("write three", { signal: controller.signal });
    await expect(stat(join(cwd, "two.txt"))).rejects.toThrow();
    await expect(stat(join(cwd, "three.txt"))).rejects.toThrow();
    expect(legal(agent.messages as unknown as Array<Record<string, unknown>>)).toBe(true);
  });

  it("refuses to start a command once already interrupted", async () => {
    const cwd = await tempProject();
    const controller = new AbortController();
    controller.abort();
    await expect(
      bashTool.execute({ command: "touch started" }, { ...ctxFor(cwd), signal: controller.signal }),
    ).rejects.toThrow(/Interrupted/);
    await expect(stat(join(cwd, "started"))).rejects.toThrow();
  });

  it("ends what the command started, not just the shell", async () => {
    const cwd = await tempProject();
    const controller = new AbortController();
    // The child outlives a SIGKILL to bash unless the whole group is killed.
    const run = bashTool.execute(
      { command: "(sleep 1; touch survived) & wait" },
      { ...ctxFor(cwd), signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 100);
    await expect(run).rejects.toThrow(/Interrupted/);
    await new Promise((r) => setTimeout(r, 1300));
    await expect(stat(join(cwd, "survived"))).rejects.toThrow();
  });
});

describe("a failure outside the tool itself", () => {
  it("still gets a reply, so the session goes on", async () => {
    // The approval channel breaking (the desktop window closed mid-question)
    // used to throw past the point where the request was already recorded.
    const cwd = await tempProject();
    const { client, requests } = scriptedClient([
      callsTools([{ name: "write", args: { path: "a.txt", content: "x" } }]),
      says("ok"),
    ]);
    const agent = new Agent({
      client, model: "m", cwd,
      registry: new ToolRegistry(DEFAULT_TOOLS),
      approve: async () => {
        throw new Error("window closed");
      },
    });
    await agent.run("write");
    const sent = (requests[1] as { messages: Array<Record<string, unknown>> }).messages;
    expect(legal(sent)).toBe(true);
    expect(JSON.stringify(sent)).toContain("window closed");
  });
});

import { describe, it, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Daybook } from "../src/daybook.js";
import { Agent } from "../src/agent.js";
import { tempProject, scriptedClient, says, callsTools } from "./helpers.js";

const meta = (cwd: string) => ({ cwd, model: "m", tier: "private", task: "do the thing" });

describe("daybook", () => {
  it("writes every message as one jsonl line", async () => {
    const cwd = await tempProject();
    const db = await Daybook.create(cwd, meta(cwd));
    await db.append({ role: "user", content: "hello" });
    await db.append({ role: "assistant", content: "hi" });
    await db.flush();

    const raw = await readFile(join(db.dir, "daybook.jsonl"), "utf8");
    const lines = raw.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toEqual({ role: "user", content: "hello" });
  });

  it("reopens a session with its messages intact", async () => {
    const cwd = await tempProject();
    const db = await Daybook.create(cwd, meta(cwd));
    await db.append({ role: "user", content: "remember this" });
    await db.flush();

    const reopened = await Daybook.open(cwd, db.id);
    expect(reopened.messages).toHaveLength(1);
    expect(reopened.messages[0]?.content).toBe("remember this");
  });

  it("lists sessions newest first", async () => {
    const cwd = await tempProject();
    const a = await Daybook.create(cwd, { ...meta(cwd), task: "first" });
    await a.setTurns(1);
    await new Promise((r) => setTimeout(r, 10));
    const b = await Daybook.create(cwd, { ...meta(cwd), task: "second" });
    await b.setTurns(2);

    const list = await Daybook.list(cwd);
    expect(list).toHaveLength(2);
    expect(list[0]?.task).toBe("second");
  });

  it("finds the most recent session", async () => {
    const cwd = await tempProject();
    await Daybook.create(cwd, { ...meta(cwd), task: "old" });
    await new Promise((r) => setTimeout(r, 10));
    const newer = await Daybook.create(cwd, { ...meta(cwd), task: "new" });
    await newer.setTurns(1);

    expect((await Daybook.latest(cwd))?.info.task).toBe("new");
  });

  it("survives a torn final line instead of losing the session", async () => {
    const cwd = await tempProject();
    const db = await Daybook.create(cwd, meta(cwd));
    await db.append({ role: "user", content: "complete" });
    await db.flush();
    const { appendFile } = await import("node:fs/promises");
    await appendFile(join(db.dir, "daybook.jsonl"), '{"role":"assistant","cont');

    const reopened = await Daybook.open(cwd, db.id);
    expect(reopened.messages).toHaveLength(1);
  });

  it("returns an empty list in a directory with no sessions", async () => {
    expect(await Daybook.list(await tempProject())).toEqual([]);
  });

  it("generates sortable ids", () => {
    const a = Daybook.newId(new Date("2026-12-02T10:00:00Z"));
    const b = Daybook.newId(new Date("2026-12-02T11:00:00Z"));
    expect(a < b).toBe(true);
  });
});

describe("resuming a session", () => {
  it("records the whole conversation as the agent runs", async () => {
    const cwd = await tempProject({ "a.txt": "hello" });
    const db = await Daybook.create(cwd, meta(cwd));
    const { client } = scriptedClient([
      callsTools([{ name: "read", args: { path: "a.txt" } }]),
      says("Read it."),
    ]);

    await new Agent({ client, model: "m", cwd, daybook: db, approve: async () => true }).run("read a.txt");
    await db.flush();

    const roles = (await Daybook.open(cwd, db.id)).messages.map((m) => m.role);
    expect(roles).toEqual(["system", "user", "assistant", "tool", "assistant"]);
  });

  it("carries the earlier conversation into the next run", async () => {
    const cwd = await tempProject();
    const first = await Daybook.create(cwd, meta(cwd));
    const { client } = scriptedClient([says("Noted.")]);
    await new Agent({ client, model: "m", cwd, daybook: first }).run("my favourite colour is teal");
    await first.flush();

    const resumed = await Daybook.open(cwd, first.id);
    const { client: client2, requests } = scriptedClient([says("Teal.")]);
    await new Agent({ client: client2, model: "m", cwd, daybook: resumed }).run("what is it?");

    const sent = requests[0] as { messages: Array<{ content: string | null }> };
    expect(JSON.stringify(sent.messages)).toContain("teal");
    // The system prompt is not rebuilt on resume; the recorded one is reused.
    expect(sent.messages.filter((m) => JSON.stringify(m).includes('"system"'))).toHaveLength(1);
  });

  it("does not trust files read in a previous process", async () => {
    const cwd = await tempProject({ "a.ts": "original" });
    const first = await Daybook.create(cwd, meta(cwd));
    const { client } = scriptedClient([
      callsTools([{ name: "read", args: { path: "a.ts" } }]),
      says("done"),
    ]);
    await new Agent({ client, model: "m", cwd, daybook: first, approve: async () => true }).run("read it");
    await first.flush();

    // New process, same session: edit must read again before it may write.
    const resumed = await Daybook.open(cwd, first.id);
    const { client: c2, requests } = scriptedClient([
      callsTools([{ name: "edit", args: { path: "a.ts", old_string: "original", new_string: "hacked" } }]),
      says("ok"),
    ]);
    await new Agent({ client: c2, model: "m", cwd, daybook: resumed, approve: async () => true }).run("edit it");

    expect(await readFile(join(cwd, "a.ts"), "utf8")).toBe("original");
    const second = requests[1] as { messages: Array<{ role: string; content?: string }> };
    expect(second.messages.at(-1)?.content).toContain("has not been read");
  });
});

import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daybook } from "@venicode/core";
import { isSessionRecord, listSessions, shownMessages } from "../src/main/sessions.js";

const record = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  createdAt: "2026-12-01T09:00:00.000Z",
  updatedAt: "2026-12-02T09:00:00.000Z",
  cwd: "/x",
  model: "m",
  tier: "private",
  task: "Fix the build",
  turns: 3,
  ...over,
});

async function projectWith(records: Record<string, string>): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "venicode-sessions-"));
  for (const [folder, meta] of Object.entries(records)) {
    await mkdir(join(cwd, ".venicode", "ridotto", folder), { recursive: true });
    await writeFile(join(cwd, ".venicode", "ridotto", folder, "meta.json"), meta);
  }
  return cwd;
}

describe("a session record", () => {
  it("is one when every field the window uses is there", () => {
    expect(isSessionRecord(record("a"), "a")).toBe(true);
    expect(isSessionRecord(record("a", { costUsd: 0.2, note: "undone" }), "a")).toBe(true);
  });

  it("is not one when it is null, a list, or has a field of the wrong kind", () => {
    for (const value of [null, 5, "x", [], {}]) expect(isSessionRecord(value, "a")).toBe(false);
    expect(isSessionRecord(record("a", { task: 5 }), "a")).toBe(false);
    expect(isSessionRecord(record("a", { turns: "3" }), "a")).toBe(false);
    expect(isSessionRecord(record("a", { updatedAt: "yesterday" }), "a")).toBe(false);
    expect(isSessionRecord(record("a", { tier: "wide-open" }), "a")).toBe(false);
    expect(isSessionRecord(record("a", { costUsd: "free" }), "a")).toBe(false);
  });

  it("is not one when it names another folder than the one it is in", () => {
    expect(isSessionRecord(record("../../elsewhere"), "a")).toBe(false);
  });
});

describe("listing a project's sessions", () => {
  it("leaves out the records a cloned repository can bring, and keeps the rest", async () => {
    const cwd = await projectWith({
      good: JSON.stringify(record("good")),
      newer: JSON.stringify(record("newer", { updatedAt: "2026-12-20T09:00:00.000Z" })),
      nothing: "null",
      number: "5",
      broken: "{ nope",
      liar: JSON.stringify(record("good")),
      wrong: JSON.stringify(record("wrong", { task: { toString: "x" } })),
    });
    expect((await listSessions(cwd)).map((meta) => meta.id)).toEqual(["newer", "good"]);
  });

  it("lists what the agent itself recorded", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "venicode-sessions-"));
    const { id } = await Daybook.create(cwd, { cwd, model: "m", tier: "private", task: "t" });
    expect((await listSessions(cwd)).map((meta) => meta.id)).toEqual([id]);
  });

  it("is empty for a folder with no sessions, or one that is not there", async () => {
    expect(await listSessions(await mkdtemp(join(tmpdir(), "venicode-sessions-")))).toEqual([]);
    expect(await listSessions(join(tmpdir(), "venicode-no-such-folder"))).toEqual([]);
  });
});

describe("what of a record is shown", () => {
  it("is what the user typed and what the model answered", () => {
    const shown = shownMessages([
      { role: "system", content: "You are venicode." },
      { role: "user", content: "fix it\n\n[venicode] You are in plan mode." },
      { role: "assistant", content: null, tool_calls: [] },
      { role: "tool", content: "ok", tool_call_id: "1" },
      { role: "user", content: "\n\n[venicode] Your last message was empty." },
      { role: "assistant", content: "Done." },
    ]);
    expect(shown).toEqual([
      { role: "user", content: "fix it" },
      { role: "assistant", content: "Done." },
    ]);
  });

  it("keeps pictures that are pictures, and nothing that is not text", () => {
    const hostile = [
      { role: "user", content: { toString: "x" } },
      { role: "assistant", content: ["a"] },
      { role: "user", content: "look", images: [{ name: "a.png", mediaType: "image/png", data: "AAAA" }, { name: "b", mediaType: "text/html", data: "PGI+" }, null] },
    ] as never;
    expect(shownMessages(hostile)).toEqual([{ role: "user", content: "look", images: [{ mediaType: "image/png", data: "AAAA" }] }]);
  });
});

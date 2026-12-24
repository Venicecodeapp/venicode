import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daybook } from "@venicode/core";
import type { Message } from "@venicode/venice";
import { OUTPUT_CAP, eventForWindow, readArguments, recordedChange, shownOutput, shownTarget, toolRow } from "../src/main/toolrows.js";
import { placeOfRequest, shownMessages } from "../src/main/sessions.js";

const call = (id: string, name: string, args: unknown) => ({ id, type: "function" as const, function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });

describe("a recorded tool call as a row", () => {
  it("names what each tool was aimed at, the way the running task does", () => {
    expect(shownTarget("bash", { command: "npm test" })).toBe("npm test");
    expect(shownTarget("read", { path: "src/a.ts" })).toBe("src/a.ts");
    expect(shownTarget("grep", { pattern: "TODO", path: "src" })).toBe("TODO in src");
    expect(shownTarget("glob", { pattern: "**/*.ts", path: "." })).toBe("**/*.ts");
    expect(shownTarget("fetch", { url: "https://example.com/" })).toBe("https://example.com/");
    expect(shownTarget("search", { query: " vitest " })).toBe("vitest");
    expect(shownTarget("explore", { task: "where is the router" })).toBe("where is the router");
    expect(shownTarget("mcp__notes__add", { text: "hi" })).toBe('{"text":"hi"}');
    expect(shownTarget("mcp__notes__list", {})).toBe("");
  });

  it("writes out what cannot be seen, and cuts what runs long", () => {
    expect(shownTarget("bash", { command: "echo \u202Edrowssap\u001b[2K" })).toBe("echo <U+202E>drowssap\u241b[2K");
    expect(shownTarget("bash", { command: "x".repeat(900) })).toHaveLength(400);
    expect(shownTarget("read", { path: 7 })).toBe("");
  });

  it("is ok, failed, or without an answer", () => {
    const read = call("1", "read", { path: "a.txt" });
    expect(toolRow(read, { role: "tool", tool_call_id: "1", content: "one\ntwo" })).toEqual({
      role: "tool", name: "read", target: "a.txt", ok: true, output: "one\ntwo", cut: 0,
    });
    const failed = toolRow(read, { role: "tool", tool_call_id: "1", content: "Error: a.txt does not exist\nHint: use glob" });
    expect(failed).toMatchObject({ ok: false, error: "Error: a.txt does not exist", output: "Error: a.txt does not exist\nHint: use glob" });
    expect(toolRow(read, undefined)).toMatchObject({ ok: null, output: "", cut: 0 });
  });

  it("caps the output and says how much it left out", () => {
    const { output, cut } = shownOutput("a".repeat(OUTPUT_CAP + 123));
    expect(output).toHaveLength(OUTPUT_CAP);
    expect(cut).toBe(123);
    expect(shownOutput("ok\u0007\r\nnext")).toEqual({ output: "ok\u2407\nnext", cut: 0 });
    expect(shownOutput(null)).toEqual({ output: "", cut: 0 });
  });

  it("shows an edit as the passage that went and the one that came, with what is the same around it", () => {
    const change = recordedChange("edit", { path: "a.ts", old_string: "a\nb\nold\nc\nd\ne", new_string: "a\nb\nnew\nnewer\nc\nd\ne" });
    expect(change).toEqual({
      diff: [
        { kind: "ctx", text: "a" }, { kind: "ctx", text: "b" },
        { kind: "del", text: "old" }, { kind: "add", text: "new" }, { kind: "add", text: "newer" },
        { kind: "ctx", text: "c" }, { kind: "ctx", text: "d" },
      ],
      stats: { added: 2, removed: 1 },
    });
    expect(recordedChange("edit", { old_string: "x", new_string: "y", replace_all: true })!.diff[0]).toEqual({ kind: "meta", text: "every place this passage stood" });
  });

  it("shows a write as what was written, cut where it is long, and cleaned", () => {
    expect(recordedChange("write", { path: "n.txt", content: "hello\n\u202Eworld\n" })).toEqual({
      diff: [{ kind: "add", text: "hello" }, { kind: "add", text: "<U+202E>world" }],
      stats: { added: 2, removed: 0 },
    });
    const long = recordedChange("write", { content: Array.from({ length: 200 }, (_, i) => `l${i}`).join("\n") })!;
    expect(long.diff).toHaveLength(81);
    expect(long.diff.at(-1)).toEqual({ kind: "meta", text: "… 120 more lines" });
    expect(long.stats.added).toBe(200);
  });

  it("has no change for other tools, or for arguments that are not text", () => {
    expect(recordedChange("bash", { command: "ls" })).toBeNull();
    expect(recordedChange("write", { path: "a", content: 5 })).toBeNull();
    expect(recordedChange("edit", { old_string: "a" })).toBeNull();
  });

  it("reads arguments that are not what they should be as none", () => {
    expect(readArguments("{not json")).toEqual({});
    expect(readArguments("[1,2]")).toEqual({});
    expect(readArguments(null)).toEqual({});
    expect(readArguments({ path: "a" })).toEqual({ path: "a" });
    expect(toolRow({ id: "1" } as never, undefined)).toMatchObject({ name: "?", target: "", ok: null });
    expect(toolRow(null as never, undefined)).toMatchObject({ name: "?" });
  });
});

describe("a session's record on screen", () => {
  const record: Message[] = [
    { role: "system", content: "You are venicode." },
    { role: "user", content: "editfile please" },
    { role: "assistant", content: "Looking.", tool_calls: [call("a", "read", { path: "a.txt" }), call("b", "edit", { path: "a.txt", old_string: "one", new_string: "two" })] },
    { role: "tool", tool_call_id: "a", name: "read", content: "one\n" },
    { role: "tool", tool_call_id: "b", name: "edit", content: "Error: the user denied this" },
    { role: "user", content: "\n\n[venicode] Your last message was empty." },
    { role: "assistant", content: "Changed nothing." },
    { role: "user", content: "again\n\n[venicode] You are in plan mode." },
    { role: "assistant", content: null, tool_calls: [call("c", "bash", { command: "npm test" })] },
  ];

  it("holds the tool calls where they happened, with what came of each", () => {
    const shown = shownMessages(record);
    expect(shown.map((m) => (m.role === "tool" ? `${m.name} ${m.target} ${m.ok}` : `${m.role}: ${m.content}`))).toEqual([
      "user: editfile please",
      "assistant: Looking.",
      "read a.txt true",
      "edit a.txt false",
      "assistant: Changed nothing.",
      "user: again",
      "bash npm test null",
    ]);
    const edit = shown[3]!;
    expect(edit.role === "tool" && edit.change?.stats).toEqual({ added: 1, removed: 1 });
    expect(edit.role === "tool" && edit.error).toBe("Error: the user denied this");
  });

  it("survives a record that holds anything at all", () => {
    const hostile = [null, 5, { role: "assistant", tool_calls: "x" }, { role: "assistant", tool_calls: [null, { function: 3 }, { id: 1, function: { name: 9, arguments: {} } }] }, { role: "tool", tool_call_id: 4, content: [] }] as never;
    expect(shownMessages(hostile).map((m) => m.role)).toEqual(["tool", "tool", "tool"]);
  });

  it("finds the user's nth message in the record, and only if it reads the same", () => {
    expect(placeOfRequest(record, 0, "editfile please")).toBe(1);
    // Notes are not what the user typed, and a message that is only a note is not counted.
    expect(placeOfRequest(record, 1, "again")).toBe(7);
    expect(placeOfRequest(record, 1, "something else")).toBeNull();
    expect(placeOfRequest(record, 2, "again")).toBeNull();
  });

  it("a copy cut at that place ends just before the message, and the original is as it was", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "venicode-fork-"));
    const from = await Daybook.create(cwd, { cwd, model: "m", tier: "private", task: "editfile please" });
    for (const message of record) await from.append(message);
    await from.close();

    const copy = await Daybook.fork(cwd, from.id, { upTo: placeOfRequest(record, 1, "again")! });
    await copy.close();
    expect(shownMessages(copy.messages).at(-1)).toEqual({ role: "assistant", content: "Changed nothing." });
    expect(copy.info.forkedFrom).toBe(from.id);
    expect((await Daybook.open(cwd, from.id)).messages).toHaveLength(record.length);
    // Cut at the first request: nothing of the conversation is left, and that is a session too.
    const empty = await Daybook.fork(cwd, from.id, { upTo: placeOfRequest(record, 0, "editfile please")! });
    await empty.close();
    expect(shownMessages(empty.messages)).toEqual([]);
  });
});

describe("what the window is sent of a running task", () => {
  it("is the row, not the arguments: a write's content stays in the main process", () => {
    const sent = eventForWindow({ type: "tool-start", name: "write", target: "n.txt", input: { path: "n.txt", content: "secret\n".repeat(5000) } }) as Record<string, unknown>;
    expect(sent.input).toBeUndefined();
    expect(JSON.stringify(sent).length).toBeLessThan(4000);
    expect(sent).toMatchObject({ type: "tool-start", name: "write", target: "n.txt", change: { stats: { added: 5000, removed: 0 } } });
  });

  it("cuts and cleans a result, and keeps the label of a search", () => {
    expect(eventForWindow({ type: "tool-end", name: "bash", target: "ls", ok: true, result: `a\u001b[31m${"x".repeat(OUTPUT_CAP)}` })).toMatchObject({
      type: "tool-end", name: "bash", target: "ls", ok: true, cut: 6,
    });
    expect(eventForWindow({ type: "tool-start", name: "grep", target: "src", label: "TODO in src", input: { pattern: "TODO", path: "src" } })).toEqual({
      type: "tool-start", name: "grep", target: "src", label: "TODO in src",
    });
  });

  it("leaves every other event as it is", () => {
    const event = { type: "text", text: "hello" } as const;
    expect(eventForWindow(event)).toBe(event);
  });
});

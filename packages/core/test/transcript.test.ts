import { describe, expect, it } from "vitest";
import type { Message } from "@venicode/venice";
import { addNote, PLAN_NOTE } from "../src/notes.js";
import { SUMMARY_MARK } from "../src/ledger.js";
import { INIT_TASK, transcriptMarkdown } from "../src/transcript.js";

const call = (id: string, name: string, args: unknown) => ({ id, type: "function" as const, function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });

describe("a session as Markdown", () => {
  const messages: Message[] = [
    { role: "system", content: "SYSTEM PROMPT" },
    { role: "user", content: addNote("Fix the `sum` bug", PLAN_NOTE), images: [{ name: "a.png", mediaType: "image/png", data: "AAAA" }] },
    { role: "assistant", content: null, tool_calls: [call("1", "read", { path: "src/sum.ts" }), call("2", "bash", { command: "npm test\n  -- --run ``x``" }), call("3", "write", { path: "src/sum.ts", content: "SECRET CONTENT" }), call("4", "mcp__x__y", "{not json")] },
    { role: "tool", tool_call_id: "1", content: "1  export const FILE BODY" },
    { role: "tool", tool_call_id: "2", content: "Error: exit code 1\nmany lines of output" },
    { role: "tool", tool_call_id: "3", content: "Wrote src/sum.ts" },
    { role: "tool", tool_call_id: "4", content: "ok" },
    { role: "user", content: addNote("", "the answer was empty") },
    { role: "user", content: `${SUMMARY_MARK}\n\nFILES` },
    { role: "assistant", content: "Fixed in src/sum.ts:3." },
    { role: "assistant", content: "" },
  ];
  const text = transcriptMarkdown(messages, { id: "20261224-101010-ab12", model: "m", tier: "private", createdAt: "2026-12-24T10:10:10.000Z" });

  it("holds what was asked and answered, and which tools were used on what", () => {
    expect(text).toMatch(/^# venicode session 20261224-101010-ab12\n\nm · private · 2026-12-24 10:10\n/);
    expect(text).toContain("## You\n\nFix the `sum` bug\n\n*1 picture attached*");
    expect(text).toContain("- ` read src/sum.ts `");
    expect(text).toContain("- ``` bash npm test -- --run ``x`` ``` — failed: exit code 1");
    expect(text).toContain("- ` mcp__x__y `");
    expect(text).toContain("## venicode\n\nFixed in src/sum.ts:3.");
    expect(text.endsWith("Fixed in src/sum.ts:3.\n")).toBe(true);
  });

  it("leaves out the system prompt, venicode's own notes, summaries, and everything the tools gave back or wrote", () => {
    for (const absent of ["SYSTEM PROMPT", "[venicode]", "Plan mode", "FILE BODY", "SECRET CONTENT", "many lines", "FILES", "AAAA"]) {
      expect(text).not.toContain(absent);
    }
    expect(text.match(/## You/g)).toHaveLength(1);
    expect(text.match(/## venicode/g)).toHaveLength(2);
  });
});

describe("/init", () => {
  it("asks for the file venicode reads, written from what is really there", () => {
    expect(INIT_TASK).toContain("VENICODE.md");
    expect(INIT_TASK).toMatch(/nothing you are guessing/);
  });
});

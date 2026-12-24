import { describe, expect, it } from "vitest";
import { cutNote, recordedTool, toolDetail } from "../src/renderer/toolrow.js";
import { fakeDocument, write, type FakeElement } from "./dom.js";

const draw = (tool: Parameters<typeof recordedTool>[1]) => recordedTool(fakeDocument, tool) as unknown as FakeElement[];

describe("a tool call in the transcript", () => {
  it("is one row with the tool, what it was aimed at and how it ended", () => {
    const [row, ...rest] = draw({ role: "tool", name: "glob", target: "**/*.ts", ok: true, output: "", cut: 0 });
    expect(rest).toEqual([]);
    expect(row!.textContent).toBe("⏺glob**/*.ts✓");
    expect(row!.querySelector(".mark")!.className).toBe("mark mark-ok");
    expect(row!.querySelector("button")).toBeNull();
  });

  it("says in one line why a call failed, and keeps the rest closed under it", () => {
    const [row, error, detail] = draw({ role: "tool", name: "read", target: "nope.txt", ok: false, error: "Error: nope.txt does not exist", output: "Error: nope.txt does not exist\nHint: glob", cut: 0 });
    expect(row!.querySelector(".mark")!.textContent).toBe("✗");
    expect(error!.className).toBe("tool-error");
    expect(error!.textContent).toBe("Error: nope.txt does not exist");
    expect(detail!.hidden).toBe(true);
  });

  it("opens and closes what the call returned, from the button or the row", () => {
    const [row, detail] = draw({ role: "tool", name: "bash", target: "ls", ok: true, output: "a.txt\nb.txt", cut: 0 });
    const button = row!.querySelector("button")!;
    expect(button.getAttribute("aria-expanded")).toBe("false");
    button.fire("click");
    expect(detail!.hidden).toBe(false);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(button.getAttribute("aria-label")).toBe("Hide what bash did and returned");
    expect(detail!.querySelector(".tool-output")!.textContent).toBe("a.txt\nb.txt");
    row!.fire("click");
    expect(detail!.hidden).toBe(true);
  });

  it("shows the change line by line, and says when output was left out", () => {
    const [, detail] = draw({
      role: "tool", name: "edit", target: "a.txt", ok: true, output: "edited", cut: 12345,
      change: { diff: [{ kind: "del", text: "one" }, { kind: "add", text: "two" }, { kind: "ctx", text: "three" }], stats: { added: 1, removed: 1 } },
    });
    expect(detail!.querySelector(".tool-change")!.textContent).toBe("-one\n+two\n three\n");
    expect(detail!.querySelector(".tool-stats")!.textContent).toContain("+1 −1");
    expect(detail!.querySelector(".tool-cut")!.textContent).toBe(cutNote(12345));
    expect(cutNote(12345)).toContain("12,345 more characters are not shown");
    expect(cutNote(1)).toContain("1 more character is");
    expect(cutNote(0)).toBe("");
  });

  it("marks a call the record has no answer for, without a tick or a cross", () => {
    const [row] = draw({ role: "tool", name: "bash", target: "npm test", ok: null, output: "", cut: 0 });
    expect(row!.querySelector(".mark")!.textContent).toBe("");
    expect(row!.classList.contains("unanswered")).toBe(true);
  });

  it("puts markup from a tool on screen as the text it is", () => {
    const hostile = '<img src=x onerror="window.PWNED=1">';
    const nodes = draw({ role: "tool", name: hostile, target: hostile, ok: false, error: hostile, output: hostile, cut: 0, change: { diff: [{ kind: "add", text: hostile }], stats: { added: 1, removed: 0 } } });
    const all = nodes.map(write).join("");
    // Every tag in what was drawn is one this code made itself.
    expect([...all.matchAll(/<([A-Z]+)/g)].map((m) => m[1]).every((tag) => ["DIV", "SPAN", "PRE", "P", "BUTTON"].includes(tag!))).toBe(true);
    expect(nodes[0]!.querySelector(".target")!.textContent).toBe(hostile);
  });

  it("has nothing to open when there is neither a change nor output", () => {
    expect(toolDetail(fakeDocument, undefined, { output: "", cut: 0 })).toBeNull();
  });
});

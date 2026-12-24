import { describe, expect, it } from "vitest";
import { foldGaps, linesBelow } from "../src/renderer/approval.js";
import { missingSetup, sendsMessage } from "../src/renderer/setup.js";

const TEST = 'npm test -- --reporter=dot --testPathPattern="src/(ui|core)/.*\\.test\\.ts"';
const PUSH = "; git push --force origin HEAD:main";

describe("what an approval shows of a command", () => {
  it("is the command itself when there is nothing odd in it", () => {
    expect(foldGaps(TEST)).toEqual([{ kind: "text", text: TEST }]);
    const script = "if true; then\n    echo one\n\n    echo two\nfi";
    expect(foldGaps(script)).toEqual([{ kind: "text", text: script }]);
  });

  it("folds a long run of spaces into a mark, with the end right after it", () => {
    expect(foldGaps(TEST + " ".repeat(600) + PUSH)).toEqual([
      { kind: "text", text: TEST },
      { kind: "gap", text: "600 spaces" },
      { kind: "text", text: PUSH },
    ]);
  });

  it("folds many blank lines into a mark on a line of its own", () => {
    const pieces = foldGaps(`${TEST}${"\n".repeat(80)}git push --force`);
    expect(pieces).toEqual([
      { kind: "text", text: TEST },
      { kind: "text", text: "\n" },
      { kind: "gap", text: "79 blank lines" },
      { kind: "text", text: "\n" },
      { kind: "text", text: "git push --force" },
    ]);
  });

  it("counts lines that hold only spaces as blank, and keeps the next line's indent", () => {
    const pieces = foldGaps("a\n  \n\t\n \n    b");
    expect(pieces.map((piece) => piece.text)).toEqual(["a", "\n", "3 blank lines", "\n", "    b"]);
  });

  it("folds spaces that are not the space key's", () => {
    expect(foldGaps(`a${"\u00a0".repeat(30)}b`)[1]).toEqual({ kind: "gap", text: "30 spaces" });
    expect(foldGaps(`a${"\t".repeat(40)}b`)[1]).toEqual({ kind: "gap", text: "40 spaces" });
  });

  it("names a character that cannot be seen", () => {
    // Right-to-left override: what follows would be shown backwards.
    expect(foldGaps("echo \u202Edrowssap")).toEqual([
      { kind: "text", text: "echo " },
      { kind: "gap", text: "hidden character U+202E" },
      { kind: "text", text: "drowssap" },
    ]);
    expect(foldGaps("a\rb")[1]).toEqual({ kind: "gap", text: "hidden character U+000D" });
    expect(foldGaps("a\u200Bb")[1]).toEqual({ kind: "gap", text: "hidden character U+200B" });
  });

  it("loses nothing that can be seen", () => {
    const command = `${TEST}${" ".repeat(100)}&& rm -rf build${"\n".repeat(10)}echo done`;
    const seen = foldGaps(command).filter((piece) => piece.kind === "text").map((piece) => piece.text).join("");
    expect(seen.replace(/\s/g, "")).toBe(command.replace(/\s/g, ""));
  });
});

describe("how much of an approval is below what shows", () => {
  it("is nothing when it fits, or once it is scrolled to the end", () => {
    expect(linesBelow({ scrollHeight: 300, clientHeight: 300, scrollTop: 0 }, 18.6)).toBe(0);
    expect(linesBelow({ scrollHeight: 1534, clientHeight: 584, scrollTop: 950 }, 18.6)).toBe(0);
    expect(linesBelow({ scrollHeight: 301.5, clientHeight: 300, scrollTop: 0 }, 18.6)).toBe(0);
  });

  it("is counted in lines when it does not fit", () => {
    expect(linesBelow({ scrollHeight: 1534, clientHeight: 584, scrollTop: 0 }, 18.6)).toBe(52);
    expect(linesBelow({ scrollHeight: 1534, clientHeight: 584, scrollTop: 940 }, 18.6)).toBe(1);
  });
});

describe("a task typed before the app is set up", () => {
  it("is told everything that is missing at once", () => {
    expect(missingSetup({ hasApiKey: false, cwd: "" })).toBe(
      "Not sent yet. First add your Venice API key and choose a project folder. Your message stays in the box.",
    );
    expect(missingSetup({ hasApiKey: true, cwd: "" })).toContain("First choose a project folder.");
    expect(missingSetup({ hasApiKey: false, cwd: "/work" })).toContain("First add your Venice API key.");
  });

  it("is sent when nothing is missing", () => {
    expect(missingSetup({ hasApiKey: true, cwd: "/work" })).toBeNull();
  });
});

describe("the key that sends a message", () => {
  const key = (over: Partial<Parameters<typeof sendsMessage>[0]> = {}) => ({ key: "Enter", shiftKey: false, altKey: false, isComposing: false, ...over });

  it("is Enter, with or without Ctrl or ⌘", () => {
    expect(sendsMessage(key())).toBe(true);
    expect(sendsMessage({ ...key(), metaKey: true } as never)).toBe(true);
    expect(sendsMessage({ ...key(), ctrlKey: true } as never)).toBe(true);
  });

  it("is not Shift+Enter, which starts a new line, or any other key", () => {
    expect(sendsMessage(key({ shiftKey: true }))).toBe(false);
    expect(sendsMessage(key({ altKey: true }))).toBe(false);
    expect(sendsMessage(key({ key: "a" }))).toBe(false);
  });

  it("is never Enter while an input method is composing", () => {
    expect(sendsMessage(key({ isComposing: true }))).toBe(false);
    expect(sendsMessage(key({ keyCode: 229 }))).toBe(false);
  });
});

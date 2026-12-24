import { describe, expect, it } from "vitest";
import { applyKey, emptyInput, position, type InputState, suggest } from "../src/tui/input.js";

/** Type a string one key at a time, the way a terminal delivers it. */
function type(text: string, from: InputState = emptyInput): InputState {
  return [...text].reduce((state, char) => applyKey(state, char).state, from);
}

const enter = (state: InputState) => applyKey(state, "", { return: true });

describe("typing", () => {
  it("inserts characters at the cursor", () => {
    const state = type("hello");
    expect(state.value).toBe("hello");
    expect(state.cursor).toBe(5);
  });

  it("inserts in the middle after moving left", () => {
    let state = type("ac");
    state = applyKey(state, "", { leftArrow: true }).state;
    state = applyKey(state, "b").state;
    expect(state.value).toBe("abc");
    expect(state.cursor).toBe(2);
  });

  it("backspaces, and does nothing at the start", () => {
    expect(applyKey(type("ab"), "", { backspace: true }).state.value).toBe("a");
    expect(applyKey(emptyInput, "", { backspace: true }).state.value).toBe("");
  });

  it("moves to the start and end of the line", () => {
    const typed = type("hello");
    expect(applyKey(typed, "a", { ctrl: true }).state.cursor).toBe(0);
    expect(applyKey({ ...typed, cursor: 0 }, "e", { ctrl: true }).state.cursor).toBe(5);
  });

  it("clears the line with ctrl-u and a word with ctrl-w", () => {
    expect(applyKey(type("throw this away"), "u", { ctrl: true }).state.value).toBe("");
    expect(applyKey(type("one two"), "w", { ctrl: true }).state.value).toBe("one ");
  });
});

describe("submitting", () => {
  it("returns the line and clears the box", () => {
    const result = enter(type("fix the test"));
    expect(result.submit).toBe("fix the test");
    expect(result.state.value).toBe("");
  });

  it("ignores an empty or blank line", () => {
    expect(enter(emptyInput).submit).toBeUndefined();
    expect(enter(type("   ")).submit).toBeUndefined();
  });

  it("keeps typing on a trailing backslash instead of sending", () => {
    const result = enter(type("first line\\"));
    expect(result.submit).toBeUndefined();
    expect(result.state.value).toBe("first line\n");
  });

  it("keeps typing on Alt-Enter", () => {
    const result = applyKey(type("first"), "", { return: true, meta: true });
    expect(result.submit).toBeUndefined();
    expect(result.state.value).toBe("first\n");
  });
});

describe("pasting", () => {
  it("inserts a multi-line paste whole, and does not send it", () => {
    const result = applyKey(emptyInput, "line one\nline two\nline three");
    expect(result.submit).toBeUndefined();
    expect(result.state.value.split("\n")).toHaveLength(3);
  });

  it("normalises carriage returns so pasted Windows text is not doubled", () => {
    const result = applyKey(emptyInput, "a\r\nb\rc");
    expect(result.state.value).toBe("a\nb\nc");
  });

  it("puts a paste at the cursor, not at the end", () => {
    let state = type("ad");
    state = applyKey(state, "", { leftArrow: true }).state;
    state = applyKey(state, "bc!").state;
    expect(state.value).toBe("abc!d");
  });
});

describe("history", () => {
  it("walks back through what was sent", () => {
    let state = enter(type("first")).state;
    state = enter(type("second", state)).state;

    state = applyKey(state, "", { upArrow: true }).state;
    expect(state.value).toBe("second");
    state = applyKey(state, "", { upArrow: true }).state;
    expect(state.value).toBe("first");
    // There is nothing older, so it stays put rather than emptying the box.
    state = applyKey(state, "", { upArrow: true }).state;
    expect(state.value).toBe("first");
  });

  it("parks a half-written line and gives it back", () => {
    let state = enter(type("sent earlier")).state;
    state = type("half writt", state);

    state = applyKey(state, "", { upArrow: true }).state;
    expect(state.value).toBe("sent earlier");
    state = applyKey(state, "", { downArrow: true }).state;
    expect(state.value).toBe("half writt");
  });

  it("does not record a line twice when it is recalled and sent again", () => {
    let state = enter(type("again")).state;
    state = applyKey(state, "", { upArrow: true }).state;
    const result = enter(state);
    expect(result.submit).toBe("again");
    expect(result.state.history).toEqual(["again", "again"]);
  });

  it("moves between lines instead of through history once multi-line", () => {
    const state = applyKey(emptyInput, "alpha\nbeta").state;
    expect(position(state)).toEqual({ row: 1, column: 4 });
    const moved = applyKey(state, "", { upArrow: true }).state;
    expect(position(moved).row).toBe(0);
  });
});

describe("cursor position", () => {
  it("reports the row and column inside a multi-line value", () => {
    const state = applyKey(emptyInput, "one\ntwo\nthree").state;
    expect(position(state)).toEqual({ row: 2, column: 5 });
  });
});

describe("finishing a command with Tab", () => {
  const commands = ["/plan", "/privacy", "/go", "/model", "/models"];
  const tab = (value: string) => applyKey({ ...emptyInput, value, cursor: value.length }, "", { tab: true }, commands).state;

  it("goes all the way when one command fits, and as far as several agree", () => {
    expect(tab("/g")).toMatchObject({ value: "/go ", cursor: 4 });
    expect(tab("/p").value).toBe("/p");
    expect(tab("/pl").value).toBe("/plan ");
    expect(tab("/mo").value).toBe("/model");
    expect(tab("/model").value).toBe("/model");
  });

  it("leaves alone what is not the start of a command", () => {
    for (const value of ["", "fix /pl", "/plan now", "/nope", "/pl\nmore"]) expect(tab(value).value).toBe(value);
    expect(applyKey({ ...emptyInput, value: "/g", cursor: 2 }, "", { tab: true }).state.value).toBe("/g");
  });

  it("suggests only while a command is being typed", () => {
    expect(suggest("/", commands)).toEqual(commands);
    expect(suggest("/mo", commands)).toEqual(["/model", "/models"]);
    expect(suggest("/model x", commands)).toEqual([]);
    expect(suggest("hello", commands)).toEqual([]);
  });
});

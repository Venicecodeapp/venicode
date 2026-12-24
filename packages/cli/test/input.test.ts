import { describe, expect, it } from "vitest";
import { applyKey, boxView, completePath, emptyInput, mentionAt, paste, position, type InputState, suggest } from "../src/tui/input.js";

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

describe("keys that move and delete", () => {
  const at = (value: string, cursor: number): InputState => ({ ...emptyInput, value, cursor });
  const press = (state: InputState, key: Parameters<typeof applyKey>[2], input = "") => applyKey(state, input, key).state;

  it("Home and End go to the ends of the line the cursor is on", () => {
    expect(press(at("abc", 2), { home: true }).cursor).toBe(0);
    expect(press(at("abc", 1), { end: true }).cursor).toBe(3);
    expect(press(at("one\ntwo\nthree", 6), { home: true }).cursor).toBe(4);
    expect(press(at("one\ntwo\nthree", 5), { end: true }).cursor).toBe(7);
    expect(press(at("one\ntwo", 0), { home: true }).cursor).toBe(0);
  });

  it("Delete takes the character under the cursor, not the one before it", () => {
    expect(press(at("abc", 1), { delete: true })).toMatchObject({ value: "ac", cursor: 1 });
    expect(press(at("abc", 3), { delete: true })).toMatchObject({ value: "abc", cursor: 3 });
    expect(press(at("abc", 1), { backspace: true })).toMatchObject({ value: "bc", cursor: 0 });
    expect(press(at("abc", 0), { ctrl: true }, "d")).toMatchObject({ value: "bc", cursor: 0 });
  });

  it("Option and Ctrl with an arrow move by word", () => {
    for (const how of [{ meta: true }, { ctrl: true }]) {
      expect(press(at("one two three", 13), { ...how, leftArrow: true }).cursor).toBe(8);
      expect(press(at("one two three", 0), { ...how, rightArrow: true }).cursor).toBe(3);
      expect(press(at("one two three", 3), { ...how, rightArrow: true }).cursor).toBe(7);
    }
  });

  it("Esc b, Esc f and Esc d are word keys, and type no letter", () => {
    expect(press(at("one two", 7), { meta: true }, "b")).toMatchObject({ value: "one two", cursor: 4 });
    expect(press(at("one two", 0), { meta: true }, "f")).toMatchObject({ value: "one two", cursor: 3 });
    expect(press(at("one two", 0), { meta: true }, "d")).toMatchObject({ value: " two", cursor: 0 });
    expect(press(at("one two", 7), { meta: true, backspace: true })).toMatchObject({ value: "one ", cursor: 4 });
    expect(press(at("one two", 3), { meta: true, delete: true })).toMatchObject({ value: "one", cursor: 3 });
    // A shortcut there is none for leaves the line as it was.
    expect(press(at("one", 3), { meta: true }, "x")).toMatchObject({ value: "one", cursor: 3 });
  });

  it("goes on into history from the first line of a message of several lines", () => {
    let state = enter(type("earlier")).state;
    state = applyKey(state, "alpha\nbeta").state;
    state = press(state, { upArrow: true });
    expect(position(state).row).toBe(0);
    state = press(state, { upArrow: true });
    expect(state.value).toBe("earlier");
    state = press(state, { downArrow: true });
    expect(state.value).toBe("alpha\nbeta");
  });

  it("passes a recalled message of several lines instead of stopping in it", () => {
    let state = enter(type("first")).state;
    state = enter(applyKey(state, "two\nlines").state).state;
    state = press(state, { upArrow: true });
    expect(state.value).toBe("two\nlines");
    state = press(press(state, { upArrow: true }), { upArrow: true });
    expect(state.value).toBe("first");
  });
});

describe("characters as a person counts them", () => {
  const at = (value: string, cursor = value.length): InputState => ({ ...emptyInput, value, cursor });
  const left = (state: InputState) => applyKey(state, "", { leftArrow: true }).state;
  const backspace = (state: InputState) => applyKey(state, "", { backspace: true }).state;
  const family = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}";

  it("steps over an emoji in one move", () => {
    const state = left(at("a\u{1f600}b", 3));
    expect(state.cursor).toBe(1);
    expect(applyKey(state, "", { rightArrow: true }).state.cursor).toBe(3);
  });

  it("deletes a whole emoji, an accented letter, a family and a flag", () => {
    expect(backspace(at("a\u{1f600}")).value).toBe("a");
    expect(backspace(at("cafe\u0301")).value).toBe("caf");
    expect(backspace(at(`x${family}`)).value).toBe("x");
    expect(backspace(at("x\u{1f1f9}\u{1f1f7}")).value).toBe("x");
    expect(applyKey(at(`${family}x`, 0), "", { delete: true }).state.value).toBe("x");
  });

  it("never leaves half a character behind", () => {
    let state = at(`a\u{1f600}${family}e\u0301\u4e2d`);
    while (state.value !== "") {
      state = backspace(state);
      expect(state.value.isWellFormed()).toBe(true);
    }
  });

  it("does not send half a character that got in some other way", () => {
    expect(enter(at("ok \ud83d")).submit).toBe("ok \ufffd");
  });

  it("keeps the column when moving between lines of wide text", () => {
    // Two Chinese characters are four columns: straight below is after "abcd".
    const state = applyKey(at("\u4e2d\u6587\nabcdef", 2), "", { downArrow: true }).state;
    expect(state.cursor).toBe(3 + 4);
  });
});

describe("pasting", () => {
  it("goes in whole and is never sent", () => {
    const result = applyKey(emptyInput, "one\r\ntwo\rthree\n");
    expect(result.submit).toBeUndefined();
    expect(result.state.value).toBe("one\ntwo\nthree\n");
    expect(paste(type("a"), "b\r\nc").value).toBe("ab\nc");
  });
});

describe("the window on a long message", () => {
  const rowsOf = (view: ReturnType<typeof boxView>) =>
    view.rows.map((row) => (row.cursor ? row.cursor.before + row.cursor.at + row.cursor.after : row.text));

  it("shows a short message whole", () => {
    const view = boxView(type("hello"), 80, 10);
    expect(view).toMatchObject({ above: 0, below: 0 });
    expect(view.rows).toHaveLength(1);
    expect(view.rows[0]).toMatchObject({ first: true, cursor: { before: "hello", at: " ", after: "" } });
  });

  it("never draws more rows than it was given", () => {
    const state = paste(emptyInput, Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n"));
    for (const most of [1, 3, 10]) {
      const view = boxView(state, 80, most);
      expect(view.rows).toHaveLength(most);
      expect(view.above + view.rows.length + view.below).toBe(500);
      expect(rowsOf(view).at(-1)!.trimEnd()).toBe("line 499");
    }
  });

  it("wraps a long line by what it takes on screen, and keeps the cursor in sight", () => {
    const state = type("\u4e2d".repeat(100)); // 200 columns
    const view = boxView(state, 43, 10); // 40 columns of text
    expect(view.rows.length).toBeGreaterThanOrEqual(5);
    expect(view.rows.some((row) => row.cursor)).toBe(true);
    for (const row of rowsOf(view)) expect(row.replace(/ $/, "").length).toBeLessThanOrEqual(20);
  });

  it("shows what a control character is instead of sending it to the terminal", () => {
    const view = boxView(paste(emptyInput, "a\u001b[2Jb\tc"), 80, 10);
    const text = rowsOf(view).join("");
    expect(text).not.toContain("\u001b");
    expect(text).not.toContain("\t");
    expect(text).toContain("\u241b[2J");
  });

  it("is quick on a megabyte in one line", () => {
    const state = paste(emptyInput, "x".repeat(1_000_000));
    const started = performance.now();
    for (let i = 0; i < 50; i++) boxView(state, 100, 10);
    expect(performance.now() - started).toBeLessThan(500);
    expect(boxView(state, 100, 10).rows).toHaveLength(10);
  });
});

describe("searching the history with Ctrl-R", () => {
  const sent = ["fix the login page", "run the tests", "explain the ledger", "run the linter"];
  const start = (value = ""): InputState => applyKey({ ...type(value), history: sent }, "r", { ctrl: true }).state;
  const again = (state: InputState): InputState => applyKey(state, "r", { ctrl: true }).state;

  it("shows the newest line that holds what is typed, narrowing with each letter", () => {
    let state = start();
    expect(state.search).toMatchObject({ query: "", index: null });
    state = type("run", state);
    expect(state.value).toBe("run the linter");
    expect(state.cursor).toBe(state.value.length);
    state = type(" the t", state);
    expect(state.value).toBe("run the tests");
    expect(state.search?.query).toBe("run the t");
  });

  it("goes to the next older match on Ctrl-R, and says when there is none", () => {
    let state = again(type("the", start()));
    expect(state.value).toBe("explain the ledger");
    state = again(again(state));
    expect(state.value).toBe("fix the login page");
    expect(state.search?.oldest).toBe(false);
    state = again(state);
    expect(state.value).toBe("fix the login page");
    expect(state.search?.oldest).toBe(true);
  });

  it("passes by a line it has just shown when the same line was sent twice", () => {
    const twice = { ...emptyInput, history: ["run a", "run b", "run b"] };
    const state = again(type("run", applyKey(twice, "r", { ctrl: true }).state));
    expect(state.value).toBe("run a");
  });

  it("looks without minding capitals", () => {
    expect(type("LOGIN", start()).value).toBe("fix the login page");
  });

  it("takes the line into the box on Enter, and sends nothing", () => {
    const result = enter(type("ledger", start("half")));
    expect(result.submit).toBeUndefined();
    expect(result.state.value).toBe("explain the ledger");
    expect(result.state.search).toBeNull();
    // The next Enter is an ordinary one.
    expect(enter(result.state).submit).toBe("explain the ledger");
  });

  it("gives the line back on Esc, with the cursor where it was", () => {
    let state = applyKey(type("half typed"), "", { leftArrow: true }).state;
    state = type("run", applyKey({ ...state, history: sent }, "r", { ctrl: true }).state);
    expect(state.value).toBe("run the linter");
    state = applyKey(state, "", { escape: true }).state;
    expect(state).toMatchObject({ value: "half typed", cursor: 9, search: null });
  });

  it("keeps the line as it was while nothing matches", () => {
    const state = type("zzz", start("half typed"));
    expect(state.value).toBe("half typed");
    expect(state.search).toMatchObject({ query: "zzz", index: null });
    expect(enter(state).state.value).toBe("half typed");
  });

  it("widens the search again on Backspace", () => {
    let state = type("run the t", start());
    expect(state.value).toBe("run the tests");
    for (let i = 0; i < 6; i++) state = applyKey(state, "", { backspace: true }).state;
    expect(state.search?.query).toBe("run");
    expect(state.value).toBe("run the linter");
  });

  it("ends with what it found when a key is meant for the line", () => {
    const state = applyKey(type("login", start()), "", { leftArrow: true }).state;
    expect(state.search).toBeNull();
    expect(state.value).toBe("fix the login page");
    expect(state.cursor).toBe(state.value.length - 1);
  });

  it("takes a paste for more to look for, never for something to send", () => {
    const result = applyKey(start(), "the tests", {});
    expect(result.submit).toBeUndefined();
    expect(result.state.value).toBe("run the tests");
  });

  it("finds nothing in an empty history, and breaks nothing", () => {
    let state = applyKey(type("x"), "r", { ctrl: true }).state;
    state = again(type("a", state));
    expect(state.value).toBe("x");
    expect(applyKey(state, "", { escape: true }).state.value).toBe("x");
  });

  it("keeps five hundred lines to go back to", () => {
    let state: InputState = emptyInput;
    for (let i = 0; i < 520; i++) state = enter(type(`line ${i}`, state)).state;
    expect(state.history).toHaveLength(500);
    expect(state.history[0]).toBe("line 20");
  });
});

describe("a file named after @", () => {
  const files = ["README.md", "packages/cli/src/main.ts", "packages/cli/src/tui/input.ts", "packages/core/src/agent.ts", "src/app.ts", "src/sum.ts"];
  const tab = (state: InputState) => applyKey(state, "", { tab: true }, [], files).state;

  it("is the word the cursor stands at the end of, when that word begins with @", () => {
    expect(mentionAt("look at @src/a", 14)).toEqual({ start: 9, partial: "src/a" });
    expect(mentionAt("@", 1)).toEqual({ start: 1, partial: "" });
    expect(mentionAt("look at @src/a now", 18)).toBeNull();
    expect(mentionAt("mail me@example.com", 19)).toBeNull();
    expect(mentionAt("look at src", 11)).toBeNull();
  });

  it("is offered one folder at a time, as a shell does", () => {
    expect(completePath("", files)).toEqual(["README.md", "packages/", "src/"]);
    expect(completePath("packages/c", files)).toEqual(["packages/cli/", "packages/core/"]);
    expect(completePath("src/", files)).toEqual(["src/app.ts", "src/sum.ts"]);
  });

  it("is found by its own name when no path begins that way", () => {
    expect(completePath("input", files)).toEqual(["packages/cli/src/tui/input.ts"]);
    expect(completePath("MAIN", files)).toEqual(["packages/cli/src/main.ts"]);
    expect(completePath("nothing-like-it", files)).toEqual([]);
  });

  it("is finished by Tab as far as the candidates agree", () => {
    let state = tab(type("look at @pa"));
    expect(state.value).toBe("look at @packages/");
    state = tab(state);
    expect(state.value).toBe("look at @packages/c");
    state = tab(type("l", state));
    expect(state.value).toBe("look at @packages/cli/");
    // One folder at a time, also where a folder holds nothing but another.
    state = tab(state);
    expect(state.value).toBe("look at @packages/cli/src/");
    expect(tab(type("m", state)).value).toBe("look at @packages/cli/src/main.ts ");
  });

  it("gets a space after it only when it is a file, so that a folder can be gone into", () => {
    expect(tab(type("@REA")).value).toBe("@README.md ");
    expect(tab(type("@sr")).value).toBe("@src/");
  });

  it("is finished in the middle of a message, and the rest stays", () => {
    let state = type("see @READ and fix it");
    for (let i = 0; i < 11; i++) state = applyKey(state, "", { leftArrow: true }).state;
    state = tab(state);
    expect(state.value).toBe("see @README.md  and fix it");
    expect(state.cursor).toBe("see @README.md ".length);
  });

  it("is left alone by Tab when nothing fits, or when several files of that name do", () => {
    expect(tab(type("@zzz")).value).toBe("@zzz");
    const two = ["a/index.ts", "b/index.ts"];
    expect(applyKey(type("@index"), "", { tab: true }, [], two).state.value).toBe("@index");
  });

  it("goes to the model exactly as it was typed", () => {
    const result = enter(tab(type("explain @src/a")));
    expect(result.submit).toBe("explain @src/app.ts ");
  });

  it("does not get in the way of finishing a command", () => {
    expect(applyKey(type("/he"), "", { tab: true }, ["/help"], files).state.value).toBe("/help ");
  });

  it("can never be a name that is not in the list it was given", () => {
    // The list comes without the files the charter denies; nothing here reads the disk.
    expect(completePath(".e", files)).toEqual([]);
    expect(tab(type("@.env")).value).toBe("@.env");
  });
});

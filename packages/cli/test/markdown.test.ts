import { describe, expect, it } from "vitest";
import { cells, columnWidths, highlight, prose, spans, table, wrapWords, type Row } from "../src/tui/markdown.js";
import { width } from "../src/tui/width.js";

const text = (row: Row): string => (row.lead ?? "") + row.spans.map((span) => span.text).join("");

describe("a line of prose", () => {
  it("shows a link as its text and then its address", () => {
    expect(spans("see [the docs](https://example.com/a) now")).toEqual([
      { text: "see ", tone: "plain" },
      { text: "the docs", tone: "plain" },
      { text: " (https://example.com/a)", tone: "address" },
      { text: " now", tone: "plain" },
    ]);
  });

  it("shows an address once when the link's text is the address", () => {
    expect(spans("[https://a.example](https://a.example)")).toEqual([{ text: "https://a.example", tone: "address" }]);
    expect(spans("<https://a.example>")).toEqual([{ text: "https://a.example", tone: "address" }]);
  });

  it("tells inline code and bold apart from what is around them", () => {
    expect(spans("run `pnpm test` **now**")).toEqual([
      { text: "run ", tone: "plain" },
      { text: "pnpm test", tone: "code" },
      { text: " ", tone: "plain" },
      { text: "now", tone: "bold" },
    ]);
  });

  it("leaves a half-written link as it is", () => {
    expect(spans("see [the docs](https://exa")).toEqual([{ text: "see [the docs](https://exa", tone: "plain" }]);
  });

  it("loses no character of a line that has nothing to mark", () => {
    expect(spans("a * b [c] (d) `e")).toEqual([{ text: "a * b [c] (d) `e", tone: "plain" }]);
    expect(spans("")).toEqual([{ text: "", tone: "plain" }]);
  });
});

describe("lists and headings", () => {
  it("gives each depth of a list its own mark, and keeps the indent", () => {
    const rows = prose("- one\n  - two\n    - three\n      - four\n1. first\n   2) second", 80);
    expect(rows.map((row) => row.lead)).toEqual(["• ", "  ◦ ", "    ▪ ", "      ▪ ", "1. ", "   2) "]);
    expect(rows.map((row) => row.spans[0]!.text)).toEqual(["one", "two", "three", "four", "first", "second"]);
  });

  it("draws a heading without its hashes", () => {
    expect(prose("## What I found", 80)).toEqual([{ spans: [{ text: "What I found", tone: "heading" }] }]);
  });

  it("leaves everything else as it is written, blank lines included", () => {
    expect(prose("one\n\ntwo -- not a list\n---", 80).map(text)).toEqual(["one", "", "two -- not a list", "---"]);
  });
});

describe("a table", () => {
  const source = ["| Name | Count |", "|:-----|------:|", "| alpha | 3 |", "| be | 12000 |"];

  it("lines its columns up, and puts numbers where the rule says", () => {
    expect(table(source, 80).map(text)).toEqual(["Name  │ Count", "──────┼──────", "alpha │     3", "be    │ 12000"]);
  });

  it("is found in the middle of prose, and ends where the bars end", () => {
    const rows = prose(["Before.", ...source, "", "After | not a table."].join("\n"), 80);
    expect(rows.map(text)).toEqual(["Before.", "Name  │ Count", "──────┼──────", "alpha │     3", "be    │ 12000", "", "After | not a table."]);
    expect(rows.map((row) => row.fixed ?? false)).toEqual([false, true, true, true, true, false, false]);
  });

  it("is not made of a line that merely has a bar in it", () => {
    expect(prose("a | b\nc | d", 80).map(text)).toEqual(["a | b", "c | d"]);
  });

  it("never draws a row wider than the terminal", () => {
    const wide = ["| File | What it does |", "|---|---|", `| src/app.ts | ${"reads the options and starts everything ".repeat(6)}|`];
    for (const columns of [20, 40, 80]) {
      for (const wrap of [true, false]) {
        for (const row of table(wide, columns, { wrap })) expect(width(text(row))).toBeLessThanOrEqual(columns);
      }
    }
  });

  it("wraps a long cell inside its column, and keeps every word", () => {
    const rows = table(["| A | B |", "|---|---|", "| x | one two three four five six seven |"], 20, { wrap: true });
    expect(rows.length).toBeGreaterThan(3);
    expect(rows.slice(2).map((row) => text(row).split("│")[1]!.trim()).join(" ")).toBe("one two three four five six seven");
  });

  it("cuts a long cell with a mark while the answer is still arriving, so that it is no taller than its source", () => {
    const rows = table(["| A | B |", "|---|---|", "| x | one two three four five six seven |"], 20);
    expect(rows).toHaveLength(3);
    expect(text(rows[2]!)).toContain("…");
  });

  it("measures by columns on the screen, so that wide characters line up too", () => {
    const rows = table(["| 名前 | n |", "|---|---|", "| a | 1 |"], 40).map(text);
    expect(width(rows[0]!.split("│")[0]!)).toBe(width(rows[2]!.split("│")[0]!));
  });

  it("keeps inline code and links in a cell that fits", () => {
    const [, , row] = table(["| File | Doc |", "|---|---|", "| `a.ts` | [d](https://e.x) |"], 80);
    expect(row!.spans).toContainEqual({ text: "a.ts", tone: "code" });
    expect(row!.spans).toContainEqual({ text: " (https://e.x)", tone: "address" });
  });

  it("fills in the cells a short row leaves out", () => {
    expect(table(["| A | B | C |", "|---|---|---|", "| 1 |"], 40).map(text)[2]).toBe("1   │     │ ");
  });

  it("takes a bar inside inline code, or after a backslash, for part of the cell", () => {
    expect(cells("| `a | b` | c \\| d |")).toEqual(["`a | b`", "c | d"]);
    expect(cells("a | b")).toEqual(["a", "b"]);
  });
});

describe("the width of a table's columns", () => {
  it("is what each column needs when that fits", () => {
    expect(columnWidths([5, 10, 3], 80)).toEqual([5, 10, 3]);
  });

  it("takes from the widest first, and leaves the short ones alone", () => {
    const widths = columnWidths([4, 100, 6], 40);
    expect(widths[0]).toBe(4);
    expect(widths[2]).toBe(6);
    expect(widths.reduce((a, b) => a + b, 0) + 6).toBeLessThanOrEqual(40);
  });

  it("never goes under three columns, however narrow the terminal", () => {
    expect(columnWidths([50, 50, 50, 50], 10)).toEqual([3, 3, 3, 3]);
  });
});

describe("wrapping by words", () => {
  it("breaks at spaces, and inside a word only when it is wider than the row", () => {
    expect(wrapWords("one two three", 7)).toEqual(["one two", "three"]);
    expect(wrapWords("abcdefghij kl", 4)).toEqual(["abcd", "efgh", "ij", "kl"]);
  });

  it("gives an empty cell one empty row", () => {
    expect(wrapWords("", 5)).toEqual([""]);
  });
});

describe("the colouring of code", () => {
  const tones = (code: string, lang: string) => highlight(code, lang).map((line) => line.map((span) => `${span.tone}:${span.text}`));

  it("tells keywords, strings and comments apart in TypeScript", () => {
    expect(tones('const a = "x"; // why', "ts")).toEqual([["keyword:const", "code: a = ", 'string:"x"', "code:; ", "comment:// why"]]);
  });

  it("gives back every character, whatever it made of them", () => {
    const code = "function f() {\n  /* a\n  b */ return `t\n${x}` + 'it''s';\n}\n\n# not a comment here";
    for (const lang of ["ts", "py", "sh", "go", "rust", "json", "yaml", "cobol", undefined]) {
      expect(highlight(code, lang).map((line) => line.map((span) => span.text).join("")).join("\n")).toBe(code);
    }
  });

  it("carries a comment and a template string over several lines", () => {
    const lines = highlight("/* one\ntwo */ let x = `a\nb` + 1;", "js");
    expect(lines[0]).toEqual([{ text: "/* one", tone: "comment" }]);
    expect(lines[1]![0]).toEqual({ text: "two */", tone: "comment" });
    expect(lines[1]!.at(-1)).toEqual({ text: "`a", tone: "string" });
    expect(lines[2]![0]).toEqual({ text: "b`", tone: "string" });
  });

  it("knows Python's and a shell's comments and words", () => {
    expect(tones("def f():  # says hi", "python")[0]).toEqual(["keyword:def", "code: f():  ", "comment:# says hi"]);
    expect(tones('if [ "$a" ]; then echo x#y; fi # done', "bash")[0]).toEqual([
      "keyword:if",
      "code: [ ",
      'string:"$a"',
      "code: ]; ",
      "keyword:then",
      "code: echo x#y; ",
      "keyword:fi",
      "code: ",
      "comment:# done",
    ]);
  });

  it("does not take a quote inside a string that escapes it for the end", () => {
    expect(tones('"a\\"b" c', "js")[0]).toEqual(['string:"a\\"b"', "code: c"]);
  });

  it("leaves a language it does not know in one quiet colour", () => {
    expect(highlight("SELECT 1; -- x", "sql")).toEqual([[{ text: "SELECT 1; -- x", tone: "code" }]]);
    expect(highlight("a\nb", undefined)).toHaveLength(2);
  });

  it("reads the language from the first word after the fence", () => {
    expect(highlight("const a = 1", "TS title=x")[0]![0]).toEqual({ text: "const", tone: "keyword" });
  });
});

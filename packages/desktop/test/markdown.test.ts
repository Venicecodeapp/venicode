import { describe, it, expect } from "vitest";
import { parseInline, parseMarkdown } from "../src/renderer/markdown.js";

describe("blocks", () => {
  it("keeps prose, lists and code apart", () => {
    const blocks = parseMarkdown([
      "Fixed it.",
      "",
      "- one",
      "- two",
      "",
      "```ts",
      "const a = 1;",
      "```",
    ].join("\n"));
    expect(blocks.map((b) => b.kind)).toEqual(["paragraph", "list", "code"]);
    expect(blocks[2]).toEqual({ kind: "code", text: "const a = 1;", lang: "ts", open: false });
  });

  it("treats an unfinished fence as a block still arriving", () => {
    const blocks = parseMarkdown("Here:\n```js\nconsole.log(1)");
    expect(blocks.at(-1)).toMatchObject({ kind: "code", open: true, text: "console.log(1)" });
  });

  it("does not end a block on a shorter or different fence", () => {
    const blocks = parseMarkdown("````md\n```js\ninner\n```\n````");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ kind: "code", text: "```js\ninner\n```", open: false });
  });

  it("numbers ordered lists from where they start", () => {
    const [list] = parseMarkdown("3. third\n4. fourth");
    expect(list).toMatchObject({ kind: "list", ordered: true, start: 3 });
  });

  it("keeps single line breaks inside a paragraph", () => {
    const [p] = parseMarkdown("line one\nline two");
    expect(p).toMatchObject({ kind: "paragraph" });
    expect((p as { lines: unknown[] }).lines).toHaveLength(2);
  });

  it("recognises headings, quotes and rules", () => {
    expect(parseMarkdown("## Plan\n> note\n\n---").map((b) => b.kind)).toEqual(["heading", "quote", "rule"]);
  });
});

describe("inline", () => {
  it("finds code, strong, em and links", () => {
    expect(parseInline("run `npm test` **now**, *carefully*, see [docs](https://x.dev)")).toEqual([
      { kind: "text", text: "run " },
      { kind: "code", text: "npm test" },
      { kind: "text", text: " " },
      { kind: "strong", children: [{ kind: "text", text: "now" }] },
      { kind: "text", text: ", " },
      { kind: "em", children: [{ kind: "text", text: "carefully" }] },
      { kind: "text", text: ", see " },
      { kind: "link", text: "docs", href: "https://x.dev" },
    ]);
  });

  it("leaves snake_case_names alone", () => {
    expect(parseInline("call get_user_by_id here")).toEqual([{ kind: "text", text: "call get_user_by_id here" }]);
  });

  it("only links http and https", () => {
    const parts = parseInline("[click](javascript:alert(1)) and [file](file:///etc/passwd)");
    expect(parts.some((p) => p.kind === "link")).toBe(false);
  });
});

describe("hostile text", () => {
  it("never turns HTML into anything but text", () => {
    // Everything ends up in text nodes; no block or inline kind carries markup.
    const blocks = parseMarkdown('<img src=x onerror="alert(1)">\n<script>alert(2)</script>');
    const json = JSON.stringify(blocks);
    expect(blocks.every((b) => b.kind === "paragraph")).toBe(true);
    expect(json).toContain("<img src=x onerror");
    expect(json).not.toContain('"kind":"html"');
  });
});

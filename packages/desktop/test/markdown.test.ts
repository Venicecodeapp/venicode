import { describe, it, expect } from "vitest";
import { parseInline, parseMarkdown, renderBlocks, unchangedBlocks, updateBlocks } from "../src/renderer/markdown.js";
import { FakeText, fakeDocument, fakeElement, write, type FakeElement } from "./dom.js";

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

const ANSWER = [
  "Use this:",
  "",
  "```sh",
  "npm run build",
  "```",
  "",
  "See [the docs](https://example.com/docs) and `README.md`, then:",
  "",
  "1. run it",
  "2. read **all** of the output",
  "",
  "> a note",
  "",
  "```ts",
  "const a = 1;",
  "const b = 2;",
].join("\n");

const keys = (source: string) => parseMarkdown(source).map((block) => JSON.stringify(block));

describe("an answer that is still arriving", () => {
  it("changes only at its end: the blocks before the last stay what they were", () => {
    for (let n = 1; n < ANSWER.length; n++) {
      const before = keys(ANSWER.slice(0, n));
      const after = keys(ANSWER.slice(0, n + 1));
      expect(unchangedBlocks(before, after)).toBeGreaterThanOrEqual(Math.min(before.length, after.length) - 1);
    }
  });

  it("counts the blocks two drawings share at the start", () => {
    expect(unchangedBlocks([], ["a"])).toBe(0);
    expect(unchangedBlocks(["a", "b"], ["a", "b", "c"])).toBe(2);
    expect(unchangedBlocks(["a", "b"], ["a", "x", "c"])).toBe(1);
    expect(unchangedBlocks(["a", "b"], ["a"])).toBe(1);
  });

  it("keeps the nodes of what is finished, so a selection or a pressed button is still there", () => {
    const el = fakeElement();
    const upTo = (text: string) => ANSWER.slice(0, ANSWER.indexOf(text) + text.length);
    updateBlocks(el as unknown as Element, upTo("See [the docs](https://example.com/docs) and"), fakeDocument, { copy: () => {} });
    const [first, code, growing] = el.children as [FakeElement, FakeElement, FakeElement];
    const firstText = first.childNodes[0];
    const copyButton = code.children[0]!.children[1];
    const [see, link] = growing.childNodes;
    expect(copyButton?.textContent).toBe("Copy");

    updateBlocks(el as unknown as Element, upTo("2. read **all**"), fakeDocument, { copy: () => {} });

    expect(el.children[0]).toBe(first);
    expect(first.childNodes[0]).toBe(firstText);
    expect(el.children[1]).toBe(code);
    expect(code.children[0]!.children[1]).toBe(copyButton);
    // The paragraph that was still growing is the same paragraph, and its link the same link.
    expect(el.children[2]).toBe(growing);
    expect(growing.childNodes[0]).toBe(see);
    expect(growing.childNodes[1]).toBe(link);
    expect(el.children).toHaveLength(4);
  });

  it("adds to the text that is growing in place of putting new text there", () => {
    const el = fakeElement();
    updateBlocks(el as unknown as Element, "```ts\nconst a", fakeDocument);
    const text = el.children[0]!.children[1]!.children[0]!.childNodes[0] as FakeText;
    updateBlocks(el as unknown as Element, "```ts\nconst a = 1;\nconst b", fakeDocument);
    expect(el.children[0]!.children[1]!.children[0]!.childNodes[0]).toBe(text);
    expect(text.data).toBe("const a = 1;\nconst b");
  });

  it("draws exactly what drawing it all at once would, at every step", () => {
    const el = fakeElement();
    for (let n = 1; n <= ANSWER.length; n++) {
      const soFar = ANSWER.slice(0, n);
      updateBlocks(el as unknown as Element, soFar, fakeDocument, { copy: () => {} });
      const fresh = fakeElement();
      fresh.append(...(renderBlocks(parseMarkdown(soFar), fakeDocument, { copy: () => {} }) as unknown as FakeElement).childNodes.slice());
      expect(write(el)).toBe(write(fresh));
    }
  });

  it("takes text back when the answer is replaced by a shorter one", () => {
    const el = fakeElement();
    updateBlocks(el as unknown as Element, "one\n\ntwo\n\nthree", fakeDocument);
    updateBlocks(el as unknown as Element, "one", fakeDocument);
    expect(write(el)).toBe('<DIV><P>"one"</P></DIV>');
  });
});

describe("tables", () => {
  const TABLE = ["| Name | Count | Note |", "|:-----|------:|:----:|", "| a | 1 | `x|y` |", "| b \\| c | 22 |", "", "after"].join("\n");

  it("are a head, how each column is lined up, and rows as wide as the head", () => {
    const [table, after] = parseMarkdown(TABLE);
    expect(table).toMatchObject({ kind: "table", align: ["left", "right", "center"] });
    const t = table as Extract<ReturnType<typeof parseMarkdown>[number], { kind: "table" }>;
    expect(t.head).toEqual([[{ kind: "text", text: "Name" }], [{ kind: "text", text: "Count" }], [{ kind: "text", text: "Note" }]]);
    expect(t.rows).toHaveLength(2);
    // A bar inside code, or after a backslash, is part of the cell.
    expect(t.rows[0]![2]).toEqual([{ kind: "code", text: "x|y" }]);
    expect(t.rows[1]).toEqual([[{ kind: "text", text: "b | c" }], [{ kind: "text", text: "22" }], []]);
    expect(after).toMatchObject({ kind: "paragraph" });
  });

  it("work without bars at the ends, and end a paragraph that stands right above", () => {
    const blocks = parseMarkdown("Results:\na | b\n--- | ---\n1 | 2");
    expect(blocks.map((b) => b.kind)).toEqual(["paragraph", "table"]);
    expect(blocks[1]).toMatchObject({ align: [null, null] });
  });

  it("are not made of a sentence with a bar in it, or of a head that has not got its divider yet", () => {
    expect(parseMarkdown("a | b\n---").map((b) => b.kind)).toEqual(["paragraph", "rule"]);
    expect(parseMarkdown("| a | b |").map((b) => b.kind)).toEqual(["paragraph"]);
    expect(parseMarkdown("| a | b |\n|---|").map((b) => b.kind)).toEqual(["paragraph"]);
    expect(parseMarkdown("| a | b |\n|---|---|").map((b) => b.kind)).toEqual(["table"]);
  });

  it("are drawn in a box that scrolls, lined up by class, with markup as text", () => {
    const el = fakeElement();
    updateBlocks(el as unknown as Element, "| a | n |\n|---|--:|\n| <img src=x onerror=1> | **2** |", fakeDocument);
    expect(write(el)).toBe(
      '<DIV><DIV class="table-wrap"><TABLE><THEAD><TR><TH>"a"</TH><TH class="right">"n"</TH></TR></THEAD>' +
        '<TBODY><TR><TD>"<img src=x onerror=1>"</TD><TD class="right"><STRONG>"2"</STRONG></TD></TR></TBODY></TABLE></DIV></DIV>',
    );
  });

  it("grow row by row as they arrive, keeping the rows that are there", () => {
    const el = fakeElement();
    updateBlocks(el as unknown as Element, "| a |\n|---|\n| 1 |", fakeDocument);
    const first = el.children[0]!.children[0]!.children[1]!.children[0];
    updateBlocks(el as unknown as Element, "| a |\n|---|\n| 1 |\n| 2 |", fakeDocument);
    const body = el.children[0]!.children[0]!.children[1]!;
    expect(body.children).toHaveLength(2);
    expect(body.children[0]).toBe(first);
  });
});

describe("colour in a code block", () => {
  it("comes when the block is whole, as nodes, and the Copy button still copies the code", () => {
    const el = fakeElement();
    let copied = "";
    const source = '```ts\nconst a = "<b>"; // note\n```';
    updateBlocks(el as unknown as Element, source.slice(0, -4), fakeDocument, { copy: (text) => (copied = text) });
    // Still arriving: plain text, and no button yet.
    expect(write(el.children[0]!.children[1]!)).toBe('<PRE><CODE>"const a = \\"<b>\\"; // note"</CODE></PRE>');

    updateBlocks(el as unknown as Element, source, fakeDocument, { copy: (text) => (copied = text) });
    const [bar, pre] = el.children[0]!.children;
    expect(write(pre!)).toBe(
      '<PRE><CODE><SPAN class="tok-keyword">"const"</SPAN>" a = "<SPAN class="tok-string">"\\"<b>\\""</SPAN>"; "<SPAN class="tok-comment">"// note"</SPAN></CODE></PRE>',
    );
    const button = bar!.children[1]!;
    expect(button.textContent).toBe("Copy");
    button.fire("click");
    expect(copied).toBe('const a = "<b>"; // note');
  });

  it("leaves a block in a language it does not know as one piece of text", () => {
    const el = fakeElement();
    updateBlocks(el as unknown as Element, "```\nconst a = 1\n```", fakeDocument);
    expect(write(el.children[0]!.children[1]!)).toBe('<PRE><CODE>"const a = 1"</CODE></PRE>');
  });
});

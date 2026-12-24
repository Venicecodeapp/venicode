/**
 * Markdown for the desktop transcript.
 *
 * The text is the model's, and models write what they are given: a README
 * that contains `<img src=x onerror=…>` comes back in the answer. So nothing
 * here touches innerHTML. The text is parsed into plain data, then built into
 * DOM nodes whose content is only ever set with textContent.
 *
 * It also has to cope with half a message. Text arrives a few tokens at a
 * time and is re-rendered as it grows, so a fence whose closing ``` has not
 * arrived yet is a code block that is still open, not an error.
 */
import { highlight } from "./highlight.js";

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; children: Inline[] }
  | { kind: "em"; children: Inline[] }
  | { kind: "link"; text: string; href: string };

export type Block =
  | { kind: "paragraph"; lines: Inline[][] }
  | { kind: "heading"; level: number; children: Inline[] }
  | { kind: "code"; text: string; lang?: string; open: boolean }
  | { kind: "list"; ordered: boolean; start: number; items: Inline[][] }
  | { kind: "quote"; lines: Inline[][] }
  | { kind: "table"; head: Inline[][]; align: Align[]; rows: Inline[][][] }
  | { kind: "rule" };

/** How a table's column is lined up; null where the table does not say. */
export type Align = "left" | "center" | "right" | null;

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const CLOSE = /^\s{0,3}(`{3,}|~{3,})\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^\s{0,3}[-*+]\s+(.*)$/;
const NUMBERED = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;

/** The row under a table's head: dashes, with a colon where a column is lined up. */
const DIVIDER = /^\s{0,3}\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

/**
 * A table row's cells. A bar inside `code` or after a backslash is part of
 * the cell; the bars at the two ends of the row are not cells.
 */
export function splitRow(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let inCode = false;
  const text = line.trim();
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\" && text[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (ch === "|" && !inCode) {
      cells.push(cell);
      cell = "";
    } else {
      if (ch === "`") inCode = !inCode;
      cell += ch;
    }
  }
  cells.push(cell);
  if (cells.length > 1 && cells[0]!.trim() === "") cells.shift();
  if (cells.length > 1 && cells.at(-1)!.trim() === "") cells.pop();
  return cells.map((part) => part.trim());
}

/**
 * A table starts where a line with a bar in it is followed by a divider with
 * as many columns. The count is what keeps a sentence with a bar in it,
 * followed by a rule, a sentence.
 */
function startsTable(lines: readonly string[], i: number): boolean {
  const head = lines[i]!;
  const divider = lines[i + 1];
  if (!head.includes("|") || divider === undefined || !DIVIDER.test(divider)) return false;
  return splitRow(head).length === splitRow(divider).length;
}

function alignOf(cell: string): Align {
  const left = cell.startsWith(":");
  const right = cell.endsWith(":");
  return left && right ? "center" : right ? "right" : left ? "left" : null;
}

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const body: string[] = [];
      i++;
      let closed = false;
      while (i < lines.length) {
        const close = CLOSE.exec(lines[i]!);
        if (close && close[1]![0] === marker[0] && close[1]!.length >= marker.length) {
          closed = true;
          i++;
          break;
        }
        body.push(lines[i]!);
        i++;
      }
      blocks.push({ kind: "code", text: body.join("\n"), ...(fence[2] ? { lang: fence[2] } : {}), open: !closed });
      continue;
    }

    if (line.trim() === "") {
      i++;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1]!.length, children: parseInline(heading[2]!) });
      i++;
      continue;
    }

    if (startsTable(lines, i)) {
      const head = splitRow(line).map(parseInline);
      const align = splitRow(lines[i + 1]!).map(alignOf);
      const rows: Inline[][][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.trim() !== "" && lines[i]!.includes("|")) {
        const cells = splitRow(lines[i]!);
        // Every row has the head's columns: a short one is filled out, a long one cut.
        rows.push(head.map((_, column) => parseInline(cells[column] ?? "")));
        i++;
      }
      blocks.push({ kind: "table", head, align, rows });
      continue;
    }

    if (RULE.test(line)) {
      blocks.push({ kind: "rule" });
      i++;
      continue;
    }

    if (BULLET.test(line) || NUMBERED.test(line)) {
      const ordered = !BULLET.test(line);
      const start = ordered ? Number(NUMBERED.exec(line)![1]) : 1;
      const items: Inline[][] = [];
      while (i < lines.length) {
        const current = lines[i]!;
        const m = ordered ? NUMBERED.exec(current) : BULLET.exec(current);
        if (m) {
          items.push(parseInline(ordered ? m[2]! : m[1]!));
          i++;
        } else if (current.trim() !== "" && /^\s{2,}\S/.test(current) && items.length > 0) {
          // A wrapped continuation of the previous item.
          items[items.length - 1]!.push({ kind: "text", text: " " }, ...parseInline(current.trim()));
          i++;
        } else {
          break;
        }
      }
      blocks.push({ kind: "list", ordered, start, items });
      continue;
    }

    if (QUOTE.test(line)) {
      const quoted: Inline[][] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) {
        quoted.push(parseInline(QUOTE.exec(lines[i]!)![1]!));
        i++;
      }
      blocks.push({ kind: "quote", lines: quoted });
      continue;
    }

    // A paragraph runs until a blank line or the start of another block.
    // Single line breaks are kept: in a chat answer they are meant.
    const para: Inline[][] = [];
    while (i < lines.length) {
      const current = lines[i]!;
      if (
        current.trim() === "" ||
        FENCE.test(current) ||
        HEADING.test(current) ||
        RULE.test(current) ||
        BULLET.test(current) ||
        NUMBERED.test(current) ||
        QUOTE.test(current) ||
        (para.length > 0 && startsTable(lines, i))
      ) {
        break;
      }
      para.push(parseInline(current));
      i++;
    }
    blocks.push({ kind: "paragraph", lines: para });
  }
  return blocks;
}

/**
 * `code`, **strong**, *em* / _em_, and [links](https://…). Underscores only
 * count at word edges, so snake_case_names stay as they are. Only http and
 * https links become links; anything else stays text.
 */
const INLINE =
  /`([^`\n]+)`|\*\*(.+?)\*\*|__(.+?)__|\*([^*\s][^*]*?)\*|(?<![\w])_([^_\s][^_]*?)_(?![\w])|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  INLINE.lastIndex = 0;
  let m: RegExpExecArray | null;
  const matches: RegExpExecArray[] = [];
  while ((m = INLINE.exec(text)) !== null) matches.push(m);

  for (const match of matches) {
    if (match.index > last) out.push({ kind: "text", text: text.slice(last, match.index) });
    if (match[1] !== undefined) out.push({ kind: "code", text: match[1] });
    else if (match[2] !== undefined) out.push({ kind: "strong", children: parseInline(match[2]) });
    else if (match[3] !== undefined) out.push({ kind: "strong", children: parseInline(match[3]) });
    else if (match[4] !== undefined) out.push({ kind: "em", children: parseInline(match[4]) });
    else if (match[5] !== undefined) out.push({ kind: "em", children: parseInline(match[5]) });
    else if (match[6] !== undefined && match[7] !== undefined) out.push({ kind: "link", text: match[6], href: match[7] });
    last = match.index + match[0].length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}

export interface RenderOptions {
  /** Called when a code block's copy button is pressed. */
  copy?: (text: string) => void;
  /** Called when a link is clicked; the page itself never navigates. */
  open?: (href: string) => void;
}

/** Builds the blocks into DOM nodes. Every piece of text goes in as textContent. */
export function renderBlocks(blocks: Block[], doc: Document, opts: RenderOptions = {}): DocumentFragment {
  const frag = doc.createDocumentFragment();
  for (const block of blocks) frag.append(renderBlock(block, doc, opts));
  return frag;
}

/** How many blocks at the start are the same in both. Each block is given as its JSON. */
export function unchangedBlocks(before: readonly string[], after: readonly string[]): number {
  let same = 0;
  while (same < before.length && same < after.length && before[same] === after[same]) same++;
  return same;
}

/** The blocks each message was last drawn from, as JSON. */
const drawn = new WeakMap<Element, string[]>();

/**
 * Draw `source` into `el`, changing only what is different from last time.
 *
 * An answer arrives a few words at a time and is drawn again with each frame.
 * Building it anew every time replaces what the user is looking at sixty
 * times a second: a selection is gone before it can be copied, and a button
 * pressed in one frame is another button by the time it is let go. A block
 * that is finished does not change, so it keeps its nodes; in the block that
 * is still growing, only the end is touched.
 */
export function updateBlocks(el: Element, source: string, doc: Document, opts: RenderOptions = {}): void {
  const blocks = parseMarkdown(source);
  const keys = blocks.map((block) => JSON.stringify(block));
  const same = unchangedBlocks(drawn.get(el) ?? [], keys);
  drawn.set(el, keys);

  for (let i = same; i < blocks.length; i++) {
    const fresh = renderBlock(blocks[i]!, doc, opts) as Element;
    const old = el.children[i];
    if (!old) el.append(fresh);
    else if (sameShell(old, fresh)) patch(old, fresh);
    else old.replaceWith(fresh);
  }
  while (el.children.length > blocks.length) el.lastElementChild!.remove();
}

const ELEMENT = 1;
const TEXT = 3;

/** The same element with the same attributes, whatever is inside. */
function sameShell(a: Node, b: Node): boolean {
  return a.cloneNode(false).isEqualNode(b.cloneNode(false));
}

/**
 * Make `old` read like `fresh`, keeping every node that already does. Text
 * that only grew is added to, so a selection that began in it holds.
 */
function patch(old: Node, fresh: Node): void {
  const olds = [...old.childNodes];
  const news = [...fresh.childNodes];
  news.forEach((next, i) => {
    const now = olds[i];
    if (!now) old.appendChild(next);
    else if (now.isEqualNode(next)) return;
    else if (now.nodeType === TEXT && next.nodeType === TEXT) grow(now as Text, (next as Text).data);
    else if (now.nodeType === ELEMENT && sameShell(now, next)) patch(now, next);
    else old.replaceChild(next, now);
  });
  for (const extra of olds.slice(news.length)) old.removeChild(extra);
}

function grow(node: Text, text: string): void {
  if (text.startsWith(node.data)) node.appendData(text.slice(node.data.length));
  else node.data = text;
}

function renderBlock(block: Block, doc: Document, opts: RenderOptions): Node {
  switch (block.kind) {
    case "paragraph": {
      const p = doc.createElement("p");
      block.lines.forEach((line, n) => {
        if (n > 0) p.append(doc.createElement("br"));
        appendInline(p, line, doc, opts);
      });
      return p;
    }
    case "heading": {
      // Answers are not documents: h1 would shout. Everything sits at h3–h5.
      const h = doc.createElement(`h${Math.min(5, block.level + 2)}`);
      appendInline(h, block.children, doc, opts);
      return h;
    }
    case "rule":
      return doc.createElement("hr");
    case "quote": {
      const q = doc.createElement("blockquote");
      block.lines.forEach((line, n) => {
        if (n > 0) q.append(doc.createElement("br"));
        appendInline(q, line, doc, opts);
      });
      return q;
    }
    case "list": {
      const list = doc.createElement(block.ordered ? "ol" : "ul");
      if (block.ordered && block.start !== 1) list.setAttribute("start", String(block.start));
      for (const item of block.items) {
        const li = doc.createElement("li");
        appendInline(li, item, doc, opts);
        list.append(li);
      }
      return list;
    }
    case "table": {
      // The table sits in a box that scrolls sideways, so a wide one does not
      // push the conversation off the window.
      const wrap = doc.createElement("div");
      wrap.className = "table-wrap";
      const table = doc.createElement("table");
      const row = (tag: "th" | "td", cells: Inline[][]): HTMLElement => {
        const tr = doc.createElement("tr");
        cells.forEach((cell, column) => {
          const el = doc.createElement(tag);
          // A class, not a style: the page's policy allows no inline styles.
          const align = block.align[column];
          if (align) el.className = align;
          appendInline(el, cell, doc, opts);
          tr.append(el);
        });
        return tr;
      };
      const head = doc.createElement("thead");
      head.append(row("th", block.head));
      const body = doc.createElement("tbody");
      for (const cells of block.rows) body.append(row("td", cells));
      table.append(head, body);
      wrap.append(table);
      return wrap;
    }
    case "code": {
      const wrap = doc.createElement("div");
      wrap.className = block.open ? "code-block open" : "code-block";
      const bar = doc.createElement("div");
      bar.className = "code-bar";
      const lang = doc.createElement("span");
      lang.className = "code-lang";
      lang.textContent = block.lang ?? "";
      bar.append(lang);
      if (opts.copy && !block.open) {
        const button = doc.createElement("button");
        button.className = "code-copy";
        button.type = "button";
        button.textContent = "Copy";
        // What is copied is what the block shows when the button is pressed.
        button.addEventListener("click", () => {
          opts.copy!(wrap.querySelector("code")?.textContent ?? "");
          button.textContent = "Copied";
          setTimeout(() => (button.textContent = "Copy"), 1200);
        });
        bar.append(button);
      }
      const pre = doc.createElement("pre");
      const code = doc.createElement("code");
      // Colour comes when the block is whole. While it arrives it is drawn
      // again with every frame, and plain text is what can be added to.
      if (block.open) code.textContent = block.text;
      else {
        for (const token of highlight(block.text, block.lang)) {
          if (token.kind === null) {
            code.append(doc.createTextNode(token.text));
            continue;
          }
          const span = doc.createElement("span");
          span.className = `tok-${token.kind}`;
          span.textContent = token.text;
          code.append(span);
        }
      }
      pre.append(code);
      wrap.append(bar, pre);
      return wrap;
    }
  }
}

function appendInline(parent: HTMLElement, parts: Inline[], doc: Document, opts: RenderOptions): void {
  for (const part of parts) {
    switch (part.kind) {
      case "text":
        parent.append(doc.createTextNode(part.text));
        break;
      case "code": {
        const code = doc.createElement("code");
        code.textContent = part.text;
        parent.append(code);
        break;
      }
      case "strong":
      case "em": {
        const el = doc.createElement(part.kind);
        appendInline(el, part.children, doc, opts);
        parent.append(el);
        break;
      }
      case "link": {
        const a = doc.createElement("a");
        a.textContent = part.text;
        a.href = part.href;
        a.title = part.href;
        a.addEventListener("click", (e) => {
          e.preventDefault();
          opts.open?.(part.href);
        });
        parent.append(a);
        break;
      }
    }
  }
}

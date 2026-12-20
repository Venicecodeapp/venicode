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
  | { kind: "rule" };

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const CLOSE = /^\s{0,3}(`{3,}|~{3,})\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^\s{0,3}[-*+]\s+(.*)$/;
const NUMBERED = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;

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
        QUOTE.test(current)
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
        const text = block.text;
        button.addEventListener("click", () => {
          opts.copy!(text);
          button.textContent = "Copied";
          setTimeout(() => (button.textContent = "Copy"), 1200);
        });
        bar.append(button);
      }
      const pre = doc.createElement("pre");
      const code = doc.createElement("code");
      code.textContent = block.text;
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

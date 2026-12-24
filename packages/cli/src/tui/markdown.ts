import { clip, graphemes, width } from "./width.js";

/**
 * Just enough markdown for a terminal: fenced code with a little colour,
 * tables, lists, headings, bold, inline code and links.
 *
 * Deliberately not a markdown parser. The text arrives token by token, so the
 * segmenter has to cope with a fence that is still open — the closing ``` may
 * be several seconds away — and a half-written one must not make the screen
 * flicker between styles.
 */
export type Segment =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string; lang?: string; open: boolean };

export function segment(markdown: string): Segment[] {
  const out: Segment[] = [];
  const lines = markdown.split("\n");

  let inCode = false;
  let lang: string | undefined;
  let buffer: string[] = [];

  const flush = (kind: "text" | "code", open = false): void => {
    if (buffer.length === 0) return;
    const text = buffer.join("\n");
    if (kind === "text" && !text.trim()) {
      buffer = [];
      return;
    }
    out.push(kind === "code" ? { kind, text, ...(lang ? { lang } : {}), open } : { kind, text });
    buffer = [];
  };

  for (const line of lines) {
    const fence = /^\s*```(.*)$/.exec(line);
    if (fence) {
      if (inCode) {
        flush("code");
        inCode = false;
        lang = undefined;
      } else {
        flush("text");
        inCode = true;
        lang = fence[1]!.trim() || undefined;
      }
      continue;
    }
    buffer.push(line);
  }

  // An unterminated fence is the normal case mid-stream, not an error.
  flush(inCode ? "code" : "text", inCode);
  return out;
}

export interface InlinePart {
  text: string;
  code: boolean;
}

/** Splits a line on `backticks`, keeping the order. */
export function inline(text: string): InlinePart[] {
  const parts: InlinePart[] = [];
  const pattern = /`([^`\n]+)`/g;
  let last = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) parts.push({ text: text.slice(last, match.index), code: false });
    parts.push({ text: match[1]!, code: true });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), code: false });
  return parts.length > 0 ? parts : [{ text, code: false }];
}

/** How a piece of an answer is drawn. The colours themselves are chosen where it is drawn. */
export type Tone = "plain" | "code" | "bold" | "heading" | "dim" | "address" | "keyword" | "string" | "comment";

export interface Span {
  text: string;
  tone: Tone;
}

/** One line of an answer, ready to draw. */
export interface Row {
  spans: Span[];
  /** Stands before the line and is not wrapped with it: the indent and mark of a list item. */
  lead?: string;
  /** Already as wide as it may be: drawn on one row, never wrapped. */
  fixed?: boolean;
}

const INLINE = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|!?\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"\n]*")?\)|<(https?:\/\/[^>\s]+)>/g;

/**
 * A line of prose in pieces: inline code, bold, and links. A link is shown as
 * its text followed by its address, because a terminal has nowhere to hide an
 * address and the reader should see where a link goes.
 */
export function spans(text: string, tone: Tone = "plain"): Span[] {
  const out: Span[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    if (match.index > last) out.push({ text: text.slice(last, match.index), tone });
    const [, code, bold, label, address, bare] = match;
    if (code !== undefined) out.push({ text: code, tone: "code" });
    else if (bold !== undefined) out.push({ text: bold, tone: "bold" });
    else if (bare !== undefined) out.push({ text: bare, tone: "address" });
    else if (label === address) out.push({ text: address!, tone: "address" });
    else out.push({ text: label!, tone }, { text: ` (${address})`, tone: "address" });
    last = match.index + match[0].length;
  }
  if (last < text.length || out.length === 0) out.push({ text: text.slice(last), tone });
  return out;
}

const HEADING = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
/** The line under a table's heading: dashes between bars, with colons for the alignment. */
const RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

/** The marks of a list, by how deep the item is. */
const BULLETS = ["•", "◦", "▪"];

/**
 * Prose as rows: headings, list items with the mark of their depth, tables
 * fitted to `columns`, and everything else as it is written. `wrap` says
 * whether a table's cells may take more than one row; while an answer is
 * still arriving they may not, so that it is never taller than its source.
 */
export function prose(text: string, columns: number, opts: { wrap?: boolean } = {}): Row[] {
  const rows: Row[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.includes("|") && i + 1 < lines.length && lines[i + 1]!.includes("|") && RULE.test(lines[i + 1]!)) {
      let end = i + 2;
      while (end < lines.length && lines[end]!.includes("|") && lines[end]!.trim() !== "") end++;
      rows.push(...table(lines.slice(i, end), columns, opts));
      i = end - 1;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      rows.push({ spans: spans(heading[1]!, "heading") });
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      const indent = item[1]!.replaceAll("\t", "  ");
      const depth = Math.floor(indent.length / 2);
      const mark = /\d/.test(item[2]!) ? item[2]! : BULLETS[Math.min(depth, BULLETS.length - 1)]!;
      rows.push({ lead: `${indent}${mark} `, spans: spans(item[3]!) });
      continue;
    }
    rows.push({ spans: spans(line) });
  }
  return rows;
}

type Align = "left" | "right" | "center";

/** The cells of one line of a table. A bar after a backslash, or inside inline code, is part of a cell. */
export function cells(line: string): string[] {
  const out: string[] = [];
  let cell = "";
  let inCode = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "\\" && line[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (ch === "`") {
      inCode = !inCode;
      cell += ch;
    } else if (ch === "|" && !inCode) {
      out.push(cell.trim());
      cell = "";
    } else cell += ch;
  }
  out.push(cell.trim());
  // The bars at either end of the line enclose the row; they do not make empty cells.
  if (line.trimStart().startsWith("|")) out.shift();
  if (line.trimEnd().endsWith("|") && !line.trimEnd().endsWith("\\|")) out.pop();
  return out;
}

/** The narrowest a column gets: a letter, and the mark that says more was cut. */
const NARROWEST = 3;
const BETWEEN = " │ ";

/**
 * How wide each column is drawn. Every column gets what it needs when that
 * fits; otherwise the widest give way first, so that a column of short words
 * is not squeezed for the sake of one long sentence.
 */
export function columnWidths(natural: number[], columns: number): number[] {
  const room = Math.max(natural.length * NARROWEST, columns - BETWEEN.length * (natural.length - 1));
  const widths = natural.map((w) => Math.max(NARROWEST, w));
  let over = widths.reduce((a, b) => a + b, 0) - room;
  while (over > 0) {
    const widest = Math.max(...widths);
    if (widest <= NARROWEST) break;
    const next = Math.max(NARROWEST, ...widths.filter((w) => w < widest));
    const at = widths.flatMap((w, i) => (w === widest ? [i] : []));
    // All the widest columns come down together, to the next widest or as far as is needed.
    const each = Math.min(widest - next, Math.ceil(over / at.length));
    for (const i of at) widths[i] = widest - each;
    over -= each * at.length;
  }
  return widths;
}

/** Text cut into rows of at most `columns`, between words where there is a space to break at. */
export function wrapWords(text: string, columns: number): string[] {
  const rows: string[] = [];
  let row = "";
  const begin = (word: string): void => {
    // A word wider than the column is cut between characters.
    let piece = "";
    for (const grapheme of graphemes(word)) {
      if (width(piece + grapheme) > columns && piece !== "") {
        rows.push(piece);
        piece = "";
      }
      piece += grapheme;
    }
    row = piece;
  };
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (row === "") begin(word);
    else if (width(row) + 1 + width(word) <= columns) row += ` ${word}`;
    else {
      rows.push(row);
      begin(word);
    }
  }
  rows.push(row);
  return rows;
}

function pad(text: string, columns: number, align: Align): [before: string, after: string] {
  const spare = Math.max(0, columns - width(text));
  if (align === "right") return [" ".repeat(spare), ""];
  if (align === "center") return [" ".repeat(Math.floor(spare / 2)), " ".repeat(Math.ceil(spare / 2))];
  return ["", " ".repeat(spare)];
}

/** What a cell shows once its marks are taken away: the text that has a width. */
function shownText(cell: string): string {
  return spans(cell).map((span) => span.text).join("");
}

/**
 * A table with its columns lined up and fitted to the width. A cell that does
 * not fit is wrapped inside its column, or cut with a mark when `wrap` is off.
 */
export function table(lines: string[], columns: number, opts: { wrap?: boolean } = {}): Row[] {
  const head = cells(lines[0]!);
  const aligns = cells(lines[1]!).map((rule): Align => (rule.endsWith(":") ? (rule.startsWith(":") ? "center" : "right") : "left"));
  const body = lines.slice(2).map(cells);
  const count = Math.max(head.length, ...body.map((row) => row.length));
  const all = [head, ...body].map((row) => Array.from({ length: count }, (_, i) => row[i] ?? ""));
  const widths = columnWidths(
    Array.from({ length: count }, (_, i) => Math.max(...all.map((row) => width(shownText(row[i]!))))),
    columns,
  );

  const out: Row[] = [];
  all.forEach((row, index) => {
    const tone: Tone = index === 0 ? "bold" : "plain";
    // Null for a cell that fits: it keeps its inline code and its links.
    const fitted = row.map((cell, i) => {
      const text = shownText(cell);
      if (width(text) <= widths[i]!) return null;
      return opts.wrap ? wrapWords(text, widths[i]!) : [clip(text, widths[i]!)];
    });
    const height = Math.max(1, ...fitted.map((rows) => rows?.length ?? 1));
    for (let line = 0; line < height; line++) {
      const drawn: Span[] = [];
      row.forEach((cell, i) => {
        if (i > 0) drawn.push({ text: BETWEEN, tone: "dim" });
        const rows = fitted[i];
        const text = rows ? (rows[line] ?? "") : line === 0 ? shownText(cell) : "";
        const [before, after] = pad(text, widths[i]!, aligns[i] ?? "left");
        drawn.push({ text: before, tone });
        if (rows || line > 0) drawn.push({ text, tone });
        else drawn.push(...spans(cell, tone));
        // Nothing stands after the last column, so its padding would only be spaces at the end of a row.
        if (i < count - 1) drawn.push({ text: after, tone });
      });
      out.push({ spans: drawn.filter((span) => span.text !== ""), fixed: true });
    }
    if (index === 0) out.push({ spans: [{ text: widths.map((w) => "─".repeat(w)).join("─┼─"), tone: "dim" }], fixed: true });
  });
  return out;
}

interface Language {
  keywords: ReadonlySet<string>;
  /** What begins a comment that runs to the end of the line. */
  line: string[];
  /** A comment that can run over several lines. */
  block?: readonly [string, string];
  /** The marks a string stands between. A backtick, or a mark of three characters, may run over several lines. */
  quotes: string[];
  /** A comment mark only counts at the start of a word, as `#` does in a shell. */
  wordStart?: boolean;
}

const words = (list: string): ReadonlySet<string> => new Set(list.split(" "));

const SCRIPT: Language = {
  keywords: words(
    "as async await break case catch class const continue default delete do else enum export extends false finally for from function " +
      "if implements import in instanceof interface let new null of private protected public readonly return static super switch this " +
      "throw true try type typeof undefined var void while yield",
  ),
  line: ["//"],
  block: ["/*", "*/"],
  quotes: ["`", '"', "'"],
};
const PYTHON: Language = {
  keywords: words(
    "False None True and as assert async await break class continue def del elif else except finally for from global if import in is " +
      "lambda nonlocal not or pass raise return try while with yield",
  ),
  line: ["#"],
  quotes: ['"""', "'''", '"', "'"],
};
const SHELL: Language = {
  keywords: words("case do done elif else esac export fi for function if in local return then until while"),
  line: ["#"],
  quotes: ['"', "'"],
  wordStart: true,
};
const GO: Language = {
  keywords: words(
    "break case chan const continue default defer else fallthrough false for func go goto if import interface map nil package range " +
      "return select struct switch true type var",
  ),
  line: ["//"],
  block: ["/*", "*/"],
  quotes: ["`", '"'],
};
const RUST: Language = {
  keywords: words(
    "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return " +
      "self Self static struct super trait true type unsafe use where while",
  ),
  line: ["//"],
  block: ["/*", "*/"],
  // An apostrophe is left alone: in Rust it begins a lifetime far more often than it ends one.
  quotes: ['"'],
};
const DATA: Language = { keywords: words("true false null"), line: [], quotes: ['"'] };
const CONFIG: Language = { keywords: words("true false null yes no"), line: ["#"], quotes: ['"', "'"], wordStart: true };

const LANGUAGES: Record<string, Language> = {
  js: SCRIPT, jsx: SCRIPT, mjs: SCRIPT, cjs: SCRIPT, javascript: SCRIPT, ts: SCRIPT, tsx: SCRIPT, typescript: SCRIPT,
  py: PYTHON, python: PYTHON,
  sh: SHELL, bash: SHELL, zsh: SHELL, shell: SHELL,
  go: GO, golang: GO,
  rs: RUST, rust: RUST,
  json: DATA, jsonc: { ...DATA, line: ["//"], block: ["/*", "*/"] },
  yaml: CONFIG, yml: CONFIG, toml: CONFIG,
};

/**
 * Code, one list of pieces for each line: keywords, strings and comments are
 * told apart for the languages listed above, and everything else is plain
 * code. It is a colouring, not a parser: a wrong guess costs a colour and
 * never a character, because every character of the code comes out again.
 */
export function highlight(code: string, lang: string | undefined): Span[][] {
  const language = LANGUAGES[(lang ?? "").trim().toLowerCase().split(/[\s{,]/)[0]!];
  const lines = code.split("\n");
  if (!language) return lines.map((line) => [{ text: line, tone: "code" as const }]);

  /** What a comment or a string of several lines is waiting for, and how it is drawn. */
  let open: { until: string; tone: Tone } | null = null;
  return lines.map((line) => {
    const out: Span[] = [];
    const put = (text: string, tone: Tone): void => {
      if (text === "") return;
      const last = out.at(-1);
      if (last && last.tone === tone) last.text += text;
      else out.push({ text, tone });
    };
    let at = 0;
    while (at < line.length) {
      if (open) {
        const end = line.indexOf(open.until, at);
        if (end === -1) {
          put(line.slice(at), open.tone);
          break;
        }
        put(line.slice(at, end + open.until.length), open.tone);
        at = end + open.until.length;
        open = null;
        continue;
      }
      const rest = line.slice(at);
      const wordStarts = at === 0 || /\s/.test(line[at - 1]!);
      if (language.line.some((mark) => rest.startsWith(mark)) && (!language.wordStart || wordStarts)) {
        put(rest, "comment");
        break;
      }
      if (language.block && rest.startsWith(language.block[0])) {
        open = { until: language.block[1], tone: "comment" };
        put(language.block[0], "comment");
        at += language.block[0].length;
        continue;
      }
      const quote = language.quotes.find((mark) => rest.startsWith(mark));
      if (quote) {
        const end = closing(line, at + quote.length, quote);
        if (end !== -1) {
          put(line.slice(at, end + quote.length), "string");
          at = end + quote.length;
          continue;
        }
        put(rest, "string");
        // Only these run on to the next line; any other string ends with its line, closed or not.
        if (quote === "`" || quote.length === 3) open = { until: quote, tone: "string" };
        break;
      }
      const word = /^[A-Za-z_$][\w$]*/.exec(rest);
      if (word) {
        put(word[0], language.keywords.has(word[0]) ? "keyword" : "code");
        at += word[0].length;
        continue;
      }
      put(line[at]!, "code");
      at++;
    }
    return out.length > 0 ? out : [{ text: "", tone: "code" as const }];
  });
}

/** Where the string that began before `from` ends on this line; -1 when it does not. */
function closing(line: string, from: number, quote: string): number {
  for (let i = from; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line.startsWith(quote, i)) return i;
  }
  return -1;
}

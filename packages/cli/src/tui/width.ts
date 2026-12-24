/**
 * How much room text takes on a terminal.
 *
 * A string's length counts UTF-16 units; a terminal counts columns, and a
 * person counts characters. An emoji is two units, two columns and one
 * character; a Chinese character is one unit and two columns; an accent is one
 * unit and no column at all. Cutting or counting by length breaks all three.
 */
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Nothing here needs the slow path: one unit, one column, one character each. */
const PLAIN = /^[\x20-\x7e]*$/;

/** What a person would call one character: a letter with its accents, a whole emoji, a flag. */
export function graphemes(text: string): string[] {
  if (PLAIN.test(text)) return text.split("");
  return Array.from(segmenter.segment(text), (part) => part.segment);
}

/** The first character of the text, whole. Empty for empty text. */
export function firstGrapheme(text: string): string {
  if (text === "") return "";
  // Two plain neighbours never join, apart from the two halves of a Windows line ending.
  if (plain(text.charCodeAt(0)) && (text.length === 1 || plain(text.charCodeAt(1)))) return text[0]!;
  return segmenter.segment(text).containing(0)?.segment ?? "";
}

/** The last character of the text, whole. Empty for empty text. */
export function lastGrapheme(text: string): string {
  if (text === "") return "";
  const end = text.length - 1;
  if (plain(text.charCodeAt(end)) && (end === 0 || plain(text.charCodeAt(end - 1)))) return text[end]!;
  return segmenter.segment(text).containing(end)?.segment ?? "";
}

function plain(code: number): boolean {
  return code < 0x7f && code !== 0x0d;
}

const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|\p{Regional_Indicator}/u;
const NO_ROOM = /^[\p{Mark}\p{Cf}\p{Cc}\u200B\uFE00-\uFE0F]/u;

/** Ranges a terminal draws two columns wide: East Asian wide and fullwidth forms. */
const WIDE: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x2e80, 0x303e], [0x3041, 0x33ff],
  [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf], [0xa960, 0xa97f], [0xac00, 0xd7a3],
  [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60], [0xffe0, 0xffe6],
  [0x16fe0, 0x18aff], [0x1b000, 0x1b2ff], [0x1f200, 0x1f2ff], [0x20000, 0x3fffd],
];

function wide(code: number): boolean {
  if (code < 0x1100) return false;
  return WIDE.some(([from, to]) => code >= from && code <= to);
}

/** Columns one character takes: 0, 1 or 2. */
function columnsOf(grapheme: string): number {
  const code = grapheme.codePointAt(0)!;
  if (code >= 0x20 && code < 0x7f) return 1;
  // A tab moves to the next stop, wherever that is; the input box draws it as spaces.
  if (code === 0x09) return TAB.length;
  if (EMOJI.test(grapheme) || wide(code)) return 2;
  return NO_ROOM.test(grapheme) ? 0 : 1;
}

/** How a tab is drawn where its width has to be known. */
export const TAB = "    ";

/** Columns the text takes on one line of a terminal. */
export function width(text: string): number {
  if (PLAIN.test(text)) return text.length;
  let columns = 0;
  for (const grapheme of graphemes(text)) columns += columnsOf(grapheme);
  return columns;
}

/** The start of the text that fits in this many columns, with "…" when something was cut. */
export function clip(text: string, columns: number): string {
  if (width(text) <= columns) return text;
  let used = 0;
  let out = "";
  for (const grapheme of graphemes(text)) {
    const next = columnsOf(grapheme);
    if (used + next > columns - 1) break;
    used += next;
    out += grapheme;
  }
  return `${out}…`;
}

/**
 * Cut one line into rows of at most `columns`, breaking between characters.
 * Always at least one row, so that an empty line still takes its place.
 * `measure` says how wide a character will be drawn, when that is not its own width.
 */
export function hardWrap(line: string, columns: number, measure: (grapheme: string) => number = columnsOf): string[] {
  const room = Math.max(2, columns);
  if (PLAIN.test(line)) {
    if (line.length <= room) return [line];
    const rows: string[] = [];
    for (let at = 0; at < line.length; at += room) rows.push(line.slice(at, at + room));
    return rows;
  }
  const rows: string[] = [];
  let row = "";
  let used = 0;
  for (const grapheme of graphemes(line)) {
    const next = measure(grapheme);
    if (used + next > room && row !== "") {
      rows.push(row);
      row = "";
      used = 0;
    }
    row += grapheme;
    used += next;
  }
  rows.push(row);
  return rows;
}

import { visible } from "@venicode/core";
import { TAB, firstGrapheme, graphemes, hardWrap, lastGrapheme, width } from "./width.js";

/**
 * Line editing, as a pure function.
 *
 * Terminals hand you keystrokes one at a time and a paste as one big chunk;
 * everything interesting about an input box is the state machine in between.
 * Keeping it here means cursor movement, history and paste handling are tested
 * without a terminal, and the React component stays a few lines of markup.
 */
export interface InputState {
  value: string;
  /** An offset into `value`, always between two characters as a person counts them. */
  cursor: number;
  /** Submitted lines, oldest first. */
  history: string[];
  /** Where we are in history, or null while editing a fresh line. */
  historyIndex: number | null;
  /** The half-written line parked while browsing history. */
  stash: string;
  /** Set while Ctrl-R is looking through what was sent before. */
  search: Search | null;
}

/** A search backwards through the history. The box shows what it has found. */
export interface Search {
  /** What has been typed to look for. */
  query: string;
  /** Which line of the history is shown; null while nothing matches. */
  index: number | null;
  /** Ctrl-R was pressed and there was nothing older to go to. */
  oldest: boolean;
  /** The line as it was, for Esc to give back. */
  saved: { value: string; cursor: number };
}

export interface Key {
  upArrow?: boolean;
  downArrow?: boolean;
  leftArrow?: boolean;
  rightArrow?: boolean;
  home?: boolean;
  end?: boolean;
  return?: boolean;
  backspace?: boolean;
  delete?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  escape?: boolean;
  tab?: boolean;
}

export interface KeyResult {
  state: InputState;
  /** Set when the line was accepted. */
  submit?: string;
}

export const emptyInput: InputState = {
  value: "",
  cursor: 0,
  history: [],
  historyIndex: null,
  stash: "",
  search: null,
};

/** How many lines are kept to go back to, in the session and in the file between sessions. */
export const HISTORY_SIZE = 500;

/**
 * The commands that begin with what is typed, while what is typed is the start
 * of a command and nothing more.
 */
export function suggest(value: string, commands: readonly string[]): string[] {
  if (!/^\/[\w-]*$/.test(value)) return [];
  return commands.filter((name) => name.startsWith(value));
}

function sharedStart(words: string[]): string {
  let shared = words[0] ?? "";
  for (const word of words) {
    while (!word.startsWith(shared)) shared = shared.slice(0, -1);
  }
  return shared;
}

/** Half of a character that lost its other half. Never sent: an API answers it with an error. */
const TORN = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * The `@` word the cursor stands at the end of: where the path begins, and
 * what has been typed of it. Null when the cursor is somewhere else. An `@`
 * in the middle of a word is part of that word, as in an e-mail address.
 */
export function mentionAt(value: string, cursor: number): { start: number; partial: string } | null {
  const before = value.slice(0, cursor);
  const word = /(?:^|\s)@(\S*)$/.exec(before);
  if (!word) return null;
  return { start: cursor - word[1]!.length, partial: word[1]! };
}

/** No more candidates than this are worked out: nobody reads a longer list under the box. */
const MOST_PATHS = 50;

/**
 * What a half-typed path can become. Like a shell, one folder at a time: the
 * candidates are the names that come next, and a folder ends in a slash.
 * When no path begins that way, the files whose own name does are offered,
 * so that `@main.ts` finds it wherever it lies.
 */
export function completePath(partial: string, files: readonly string[]): string[] {
  const found = new Set<string>();
  for (const file of files) {
    if (!file.startsWith(partial)) continue;
    const next = file.indexOf("/", partial.length);
    found.add(next === -1 ? file : file.slice(0, next + 1));
    if (found.size >= MOST_PATHS) break;
  }
  if (found.size > 0 || partial === "") return [...found].sort();
  const wanted = partial.toLowerCase();
  for (const file of files) {
    if (!file.slice(file.lastIndexOf("/") + 1).toLowerCase().startsWith(wanted)) continue;
    found.add(file);
    if (found.size >= MOST_PATHS) break;
  }
  return [...found].sort();
}

/** Tab on an `@` word: as far as the candidates agree, and a space after a file that is the only one. */
function completeMention(state: InputState, files: readonly string[]): InputState {
  const mention = mentionAt(state.value, state.cursor);
  if (!mention) return state;
  const found = completePath(mention.partial, files);
  if (found.length === 0) return state;
  const only = found.length === 1 ? found[0]! : null;
  const shared = only ?? sharedStart(found);
  // Files found by their own name do not begin with what was typed; then there is nothing to agree on.
  if (!only && (shared.length <= mention.partial.length || !shared.startsWith(mention.partial))) return state;
  const text = only && !only.endsWith("/") ? `${only} ` : shared;
  const value = state.value.slice(0, mention.start) + text + state.value.slice(state.cursor);
  return withValue(state, value, mention.start + text.length);
}

/** The newest line at or before `from` that holds the query, whatever its case; null when none does. */
function findBack(history: readonly string[], query: string, from: number, not?: string): number | null {
  if (query === "") return null;
  const wanted = query.toLowerCase();
  for (let i = Math.min(from, history.length - 1); i >= 0; i--) {
    if (history[i] !== not && history[i]!.toLowerCase().includes(wanted)) return i;
  }
  return null;
}

/** The box as a search shows it: the line it found, or the line as it was while there is none. */
function searching(state: InputState, search: Search): InputState {
  const value = search.index === null ? search.saved.value : state.history[search.index]!;
  return { ...state, value, cursor: search.index === null ? search.saved.cursor : value.length, historyIndex: null, search };
}

/**
 * A key while Ctrl-R is searching. Letters narrow the search, Ctrl-R goes to
 * the next older line that matches, Enter keeps what was found in the box and
 * Esc gives back the line as it was. Nothing is sent from here: what was
 * found is a line to look at first.
 */
function searchKey(state: InputState, search: Search, input: string, key: Key, commands: readonly string[], files: readonly string[]): KeyResult {
  if (key.escape || (key.ctrl && input === "g")) {
    return { state: { ...state, value: search.saved.value, cursor: search.saved.cursor, search: null } };
  }
  if (key.return) return { state: { ...state, search: null } };
  if (key.ctrl && input === "r") {
    const older = search.index === null ? null : findBack(state.history, search.query, search.index - 1, state.history[search.index]);
    if (older === null) return { state: { ...state, search: { ...search, oldest: search.index !== null } } };
    return { state: searching(state, { ...search, index: older, oldest: false }) };
  }
  if (key.backspace || key.delete) {
    const query = search.query.slice(0, search.query.length - lastGrapheme(search.query).length);
    return { state: searching(state, { ...search, query, index: findBack(state.history, query, state.history.length - 1), oldest: false }) };
  }
  // A letter, or a paste: more to look for, from the line that is shown backwards.
  if (!key.ctrl && !key.meta && input.length > 0 && !key.tab && !/[\r\n]/.test(input) && !moves(key)) {
    const query = search.query + input;
    const from = search.index ?? state.history.length - 1;
    return { state: searching(state, { ...search, query, index: findBack(state.history, query, from), oldest: false }) };
  }
  // Any other key is meant for the line: the search ends with what it found, and the key does its work.
  return applyKey({ ...state, search: null }, input, key, commands, files);
}

function moves(key: Key): boolean {
  return Boolean(key.upArrow || key.downArrow || key.leftArrow || key.rightArrow || key.home || key.end);
}

export function applyKey(
  state: InputState,
  input: string,
  key: Key = {},
  commands: readonly string[] = [],
  files: readonly string[] = [],
): KeyResult {
  if (state.search) return searchKey(state, state.search, input, key, commands, files);
  if (key.ctrl && input === "r") {
    return { state: { ...state, search: { query: "", index: null, oldest: false, saved: { value: state.value, cursor: state.cursor } } } };
  }

  // A paste arrives as one chunk, newlines and all. It must never submit —
  // pasting a four-line stack trace should put four lines in the box, not fire
  // the first line off to the model and leave the rest behind.
  if (input.length > 1 && !key.ctrl && !key.meta) return { state: paste(state, input) };

  if (key.return) {
    // Alt/Option-Enter, and a trailing backslash, both mean "keep typing".
    if (key.meta) return { state: insert(state, "\n") };
    if (state.value.endsWith("\\")) {
      return { state: insert(withValue(state, state.value.slice(0, -1), state.cursor - 1), "\n") };
    }
    const line = state.value.replace(TORN, "\uFFFD");
    if (!line.trim()) return { state };
    return {
      state: {
        ...emptyInput,
        history: [...state.history, line].slice(-HISTORY_SIZE),
      },
      submit: line,
    };
  }

  if (key.home) return { state: { ...state, cursor: lineStart(state) } };
  if (key.end) return { state: { ...state, cursor: lineEnd(state) } };

  // By word: Option or Ctrl with an arrow. macOS Terminal sends Esc b and
  // Esc f for Option with an arrow, which arrive as meta with a letter.
  if (key.meta || key.ctrl) {
    if (key.leftArrow) return { state: { ...state, cursor: wordStart(state) } };
    if (key.rightArrow) return { state: { ...state, cursor: wordEnd(state) } };
  }
  if (key.meta) {
    if (key.backspace) return { state: remove(state, wordStart(state), state.cursor) };
    if (key.delete) return { state: remove(state, state.cursor, wordEnd(state)) };
    switch (input) {
      case "b":
        return { state: { ...state, cursor: wordStart(state) } };
      case "f":
        return { state: { ...state, cursor: wordEnd(state) } };
      case "d":
        return { state: remove(state, state.cursor, wordEnd(state)) };
      default:
        // Option with any other key is a shortcut we do not have, not a letter to type.
        return { state };
    }
  }

  if (key.ctrl) {
    switch (input) {
      case "a":
        return { state: { ...state, cursor: lineStart(state) } };
      case "e":
        return { state: { ...state, cursor: lineEnd(state) } };
      case "u":
        return { state: withValue(state, "", 0) };
      case "w":
        return { state: remove(state, wordStart(state), state.cursor) };
      case "k":
        return { state: withValue(state, state.value.slice(0, state.cursor), state.cursor) };
      case "d":
        return { state: remove(state, state.cursor, after(state)) };
      default:
        return { state };
    }
  }

  if (key.backspace) return { state: remove(state, before(state), state.cursor) };
  // Delete takes the character under the cursor, and leaves the one before it alone.
  if (key.delete) return { state: remove(state, state.cursor, after(state)) };

  if (key.leftArrow) return { state: { ...state, cursor: before(state) } };
  if (key.rightArrow) return { state: { ...state, cursor: after(state) } };

  // Up and down move between the lines of the box. From its first line, up
  // goes on to what was sent before; from its last, down comes back. A message
  // of several lines in the history is then one more thing to pass, not a wall.
  if (key.upArrow) return { state: position(state).row === 0 ? back(state) : moveLine(state, -1) };
  if (key.downArrow) return { state: onLastLine(state) ? forward(state) : moveLine(state, 1) };

  if (key.tab) {
    // As far as the candidates agree; all the way, with room for an argument, when there is one.
    const found = suggest(state.value, commands);
    if (found.length === 0) return { state: completeMention(state, files) };
    const value = found.length === 1 ? `${found[0]} ` : sharedStart(found);
    return { state: withValue(state, value, value.length) };
  }

  if (key.escape || input.length === 0) return { state };

  return { state: insert(state, input) };
}

/** Text from the clipboard goes in whole, whatever is in it, and is never sent by itself. */
export function paste(state: InputState, text: string): InputState {
  return insert(state, text.replace(/\r\n?/g, "\n"));
}

function insert(state: InputState, text: string): InputState {
  return withValue(
    state,
    state.value.slice(0, state.cursor) + text + state.value.slice(state.cursor),
    state.cursor + text.length,
  );
}

/** Take out what lies between two offsets, and leave the cursor where it was. */
function remove(state: InputState, from: number, to: number): InputState {
  if (from === to) return state;
  return withValue(state, state.value.slice(0, from) + state.value.slice(to), from);
}

function withValue(state: InputState, value: string, cursor: number): InputState {
  return { ...state, value, cursor: clamp(cursor, 0, value.length), historyIndex: null };
}

/**
 * Where the character before the cursor begins. A character is what a person
 * sees as one: an emoji is two or more units of the string, and half of one is
 * not text.
 */
function before(state: InputState): number {
  const { value, cursor } = state;
  if (cursor === 0) return 0;
  const start = lineStart(state);
  if (start === cursor) return cursor - 1;
  return cursor - lastGrapheme(value.slice(start, cursor)).length;
}

/** Where the character under the cursor ends. */
function after(state: InputState): number {
  const { value, cursor } = state;
  if (cursor === value.length) return cursor;
  const end = lineEnd(state);
  if (end === cursor) return cursor + 1;
  return cursor + firstGrapheme(value.slice(cursor, end)).length;
}

/** One step back through history, parking the current line on the way out. */
function back(state: InputState): InputState {
  if (state.history.length === 0) return state;
  const index = state.historyIndex === null ? state.history.length - 1 : state.historyIndex - 1;
  if (index < 0) return state;
  const value = state.history[index]!;
  return {
    ...state,
    value,
    cursor: value.length,
    historyIndex: index,
    stash: state.historyIndex === null ? state.value : state.stash,
  };
}

/** Forward through history; past the end, the parked line comes back. */
function forward(state: InputState): InputState {
  if (state.historyIndex === null) return state;
  const index = state.historyIndex + 1;
  if (index >= state.history.length) {
    return { ...state, value: state.stash, cursor: state.stash.length, historyIndex: null, stash: "" };
  }
  const value = state.history[index]!;
  return { ...state, value, cursor: value.length, historyIndex: index };
}

function moveLine(state: InputState, direction: -1 | 1): InputState {
  const lines = state.value.split("\n");
  const { row, column } = position(state);
  const target = row + direction;
  if (target < 0 || target >= lines.length) return state;

  let offset = 0;
  for (let i = 0; i < target; i++) offset += lines[i]!.length + 1;
  // Straight up or down on the screen, which is not the same offset when a line has wide characters.
  return { ...state, cursor: offset + offsetAt(lines[target]!, width(lines[row]!.slice(0, column))) };
}

/** The offset in a line that is this many columns in, or as near before it as a character begins. */
function offsetAt(line: string, columns: number): number {
  let used = 0;
  let offset = 0;
  for (const grapheme of graphemes(line)) {
    const next = width(grapheme);
    if (used + next > columns) break;
    used += next;
    offset += grapheme.length;
  }
  return offset;
}

export function position(state: InputState): { row: number; column: number } {
  const before = state.value.slice(0, state.cursor);
  const lines = before.split("\n");
  return { row: lines.length - 1, column: lines.at(-1)!.length };
}

function onLastLine(state: InputState): boolean {
  return !state.value.includes("\n", state.cursor);
}

function lineStart(state: InputState): number {
  const index = state.value.lastIndexOf("\n", state.cursor - 1);
  return index === -1 || state.cursor === 0 ? 0 : index + 1;
}

function lineEnd(state: InputState): number {
  const index = state.value.indexOf("\n", state.cursor);
  return index === -1 ? state.value.length : index;
}

/** A word is what stands between spaces, as Ctrl-W has always taken it. */
function wordStart(state: InputState): number {
  return state.value.slice(0, state.cursor).replace(/\S*\s*$/, "").length;
}

function wordEnd(state: InputState): number {
  return state.cursor + /^\s*\S*/.exec(state.value.slice(state.cursor))![0].length;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(Math.max(n, min), max);
}

/** One row of the box as it is drawn. */
export interface BoxRow {
  /** The text of the row, when the cursor is not on it. */
  text: string;
  /** The row split around the cursor, when it is here. */
  cursor?: { before: string; at: string; after: string };
  /** The very first row of the message, which carries the prompt sign. */
  first: boolean;
}

export interface BoxView {
  rows: BoxRow[];
  /** Lines of the message that are out of sight above and below. */
  above: number;
  below: number;
}

/**
 * The part of the box that is drawn: the rows around the cursor, at most
 * `most` of them.
 *
 * Everything that changes on screen has to stay shorter than the terminal, or
 * each keystroke prints the whole box again into the scrollback. A pasted
 * stack trace of two hundred lines is still all there, and all of it is sent;
 * only this window of it is on screen.
 */
export function boxView(state: InputState, columns: number, most: number): BoxView {
  const lines = state.value.split("\n");
  const { row, column } = position(state);
  // Two columns for the prompt sign, one so that the cursor has room after a full row.
  const room = Math.max(4, columns - 3);
  const height = Math.max(1, most);

  // The cursor's own line first, then its neighbours while there is room, so
  // that a paste of thousands of lines costs no more to draw than ten.
  const own = wrapAround(lines[row]!, column, room);
  let rows = own.rows.map((text, index): BoxRow => ({
    text,
    first: row === 0 && index === 0 && own.above === 0,
    ...(index === own.cursorRow ? { cursor: own.cursor } : {}),
  }));
  let cursorRow = own.cursorRow;
  let { above, below } = own;
  let top = row;
  let bottom = row;
  while (rows.length < height && (top > 0 || bottom < lines.length - 1)) {
    if (bottom < lines.length - 1) {
      const next = someRows(lines[++bottom]!, room, height, "start");
      rows = [...rows, ...next.rows.map((text): BoxRow => ({ text, first: false }))];
      below += next.hidden;
    }
    if (rows.length < height && top > 0) {
      const next = someRows(lines[--top]!, room, height, "end");
      const added = next.rows.map((text, index): BoxRow => ({ text, first: top === 0 && index === 0 && next.hidden === 0 }));
      rows = [...added, ...rows];
      cursorRow += added.length;
      above += next.hidden;
    }
  }

  // More than fits: keep the cursor's row in the middle, without leaving a gap at either end.
  const from = clamp(cursorRow - Math.floor(height / 2), 0, Math.max(0, rows.length - height));
  const drawn = rows.slice(from, from + height);
  return {
    rows: drawn,
    above: top + above + from,
    below: lines.length - 1 - bottom + below + (rows.length - from - drawn.length),
  };
}

/** Nothing in it needs care: no control character, no tab, nothing wide. */
const PLAIN = /^[\x20-\x7e]*$/;

/** Text as the box draws it: nothing in it acts on the terminal, and a tab has a width. */
function shown(text: string): string {
  return PLAIN.test(text) ? text : visible(text, { prose: true }).replaceAll("\t", TAB);
}

/** Rows of a line, each as wide as it will be once drawn. */
function rowsOf(line: string, room: number): string[] {
  return hardWrap(line, room, (grapheme) => width(shown(grapheme)));
}

/** How many rows of a long line are worked out on either side of the cursor. */
const ROWS_AROUND = 12;

/**
 * The first or the last rows of a line next to the cursor's. A pasted line can
 * be a megabyte long, so only as much of it as can be on screen is measured;
 * `hidden` is about how many rows the rest would take.
 */
function someRows(line: string, room: number, want: number, which: "start" | "end"): { rows: string[]; hidden: number } {
  const span = room * want;
  if (line.length <= span) return { rows: rowsOf(line, room).map(shown), hidden: 0 };
  const cut = which === "start" ? wholeUnits(line, span) : wholeUnits(line, line.length - span);
  const part = which === "start" ? line.slice(0, cut) : line.slice(cut);
  return { rows: rowsOf(part, room).map(shown), hidden: Math.ceil((line.length - part.length) / room) };
}

/** One line cut into rows around the cursor, with the row the cursor is on split around it. */
function wrapAround(
  line: string,
  column: number,
  room: number,
): { rows: string[]; cursorRow: number; cursor: { before: string; at: string; after: string }; above: number; below: number } {
  // The rows far before the cursor are skipped a row's worth of characters at
  // a time, which keeps the others where they were while the cursor moves.
  const span = room * ROWS_AROUND;
  const skipped = column > span ? wholeUnits(line, Math.floor((column - span) / room) * room) : 0;
  const until = wholeUnits(line, column + span);

  const rows = rowsOf(line.slice(skipped, until), room);
  let offset = skipped;
  let cursorRow = rows.length - 1;
  for (let i = 0; i < rows.length; i++) {
    const end = offset + rows[i]!.length;
    // At the seam between two rows the cursor belongs to the start of the second.
    if (column < end || i === rows.length - 1) {
      cursorRow = i;
      break;
    }
    offset = end;
  }
  const text = rows[cursorRow]!;
  const inRow = clamp(column - offset, 0, text.length);
  const under = shown(firstGrapheme(text.slice(inRow)));
  return {
    rows: rows.map(shown),
    cursorRow,
    cursor: {
      before: shown(text.slice(0, inRow)),
      // Past the end of the line, or on a mark that takes no room, there would be nothing to light up.
      at: width(under) === 0 ? ` ${under}` : under,
      after: shown(text.slice(inRow + firstGrapheme(text.slice(inRow)).length)),
    },
    above: Math.floor(skipped / room),
    below: Math.ceil((line.length - until) / room),
  };
}

/** An offset moved back if it would otherwise fall between the two halves of a character. */
function wholeUnits(text: string, offset: number): number {
  const at = clamp(offset, 0, text.length);
  const code = text.charCodeAt(at);
  return at > 0 && code >= 0xdc00 && code <= 0xdfff ? at - 1 : at;
}

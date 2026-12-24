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
  cursor: number;
  /** Submitted lines, oldest first. */
  history: string[];
  /** Where we are in history, or null while editing a fresh line. */
  historyIndex: number | null;
  /** The half-written line parked while browsing history. */
  stash: string;
}

export interface Key {
  upArrow?: boolean;
  downArrow?: boolean;
  leftArrow?: boolean;
  rightArrow?: boolean;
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
};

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

export function applyKey(state: InputState, input: string, key: Key = {}, commands: readonly string[] = []): KeyResult {
  // A paste arrives as one chunk, newlines and all. It must never submit —
  // pasting a four-line stack trace should put four lines in the box, not fire
  // the first line off to the model and leave the rest behind.
  if (input.length > 1 && !key.ctrl && !key.meta) {
    return { state: insert(state, input.replace(/\r\n?/g, "\n")) };
  }

  if (key.return) {
    // Alt/Option-Enter, and a trailing backslash, both mean "keep typing".
    if (key.meta) return { state: insert(state, "\n") };
    if (state.value.endsWith("\\")) {
      return { state: insert(withValue(state, state.value.slice(0, -1), state.cursor - 1), "\n") };
    }
    const line = state.value;
    if (!line.trim()) return { state };
    return {
      state: {
        ...emptyInput,
        history: [...state.history, line].slice(-200),
      },
      submit: line,
    };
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
        return { state: deleteWord(state) };
      case "k":
        return { state: withValue(state, state.value.slice(0, state.cursor), state.cursor) };
      default:
        return { state };
    }
  }

  if (key.backspace || (key.delete && !key.shift)) {
    if (state.cursor === 0) return { state };
    return {
      state: withValue(
        state,
        state.value.slice(0, state.cursor - 1) + state.value.slice(state.cursor),
        state.cursor - 1,
      ),
    };
  }

  if (key.leftArrow) return { state: { ...state, cursor: Math.max(0, state.cursor - 1) } };
  if (key.rightArrow) {
    return { state: { ...state, cursor: Math.min(state.value.length, state.cursor + 1) } };
  }

  // Up and down walk history only while the box holds a single line; once it
  // is multi-line they move between those lines, which is what you want when
  // you have just pasted something and need to fix line three.
  if (key.upArrow) return { state: state.value.includes("\n") ? moveLine(state, -1) : back(state) };
  if (key.downArrow) {
    return { state: state.value.includes("\n") ? moveLine(state, 1) : forward(state) };
  }

  if (key.tab) {
    // As far as the candidates agree; all the way, with room for an argument, when there is one.
    const found = suggest(state.value, commands);
    if (found.length === 0) return { state };
    const value = found.length === 1 ? `${found[0]} ` : sharedStart(found);
    return { state: withValue(state, value, value.length) };
  }

  if (key.escape || input.length === 0) return { state };

  return { state: insert(state, input) };
}

function insert(state: InputState, text: string): InputState {
  return withValue(
    state,
    state.value.slice(0, state.cursor) + text + state.value.slice(state.cursor),
    state.cursor + text.length,
  );
}

function withValue(state: InputState, value: string, cursor: number): InputState {
  return { ...state, value, cursor: clamp(cursor, 0, value.length), historyIndex: null };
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
  return { ...state, cursor: offset + Math.min(column, lines[target]!.length) };
}

export function position(state: InputState): { row: number; column: number } {
  const before = state.value.slice(0, state.cursor);
  const lines = before.split("\n");
  return { row: lines.length - 1, column: lines.at(-1)!.length };
}

function lineStart(state: InputState): number {
  const index = state.value.lastIndexOf("\n", state.cursor - 1);
  return index === -1 ? 0 : index + 1;
}

function lineEnd(state: InputState): number {
  const index = state.value.indexOf("\n", state.cursor);
  return index === -1 ? state.value.length : index;
}

function deleteWord(state: InputState): InputState {
  const before = state.value.slice(0, state.cursor);
  const trimmed = before.replace(/\S*\s*$/, "");
  return withValue(state, trimmed + state.value.slice(state.cursor), trimmed.length);
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(Math.max(n, min), max);
}

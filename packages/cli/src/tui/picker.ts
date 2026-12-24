import { clip, width } from "./width.js";

/**
 * A list to pick one thing from, as a pure function like the input box: the
 * keys and what is on screen are worked out here, and the component only
 * draws the result.
 */
export interface PickerItem {
  label: string;
  /** Said after the label, dimmed: how old, how long. */
  detail?: string;
}

export interface PickerState {
  title: string;
  items: PickerItem[];
  /** The item the arrow keys are on. */
  index: number;
  /** One line under the list, for what the user should know before choosing. */
  note?: string;
}

export interface PickerKeys {
  upArrow?: boolean;
  downArrow?: boolean;
  pageUp?: boolean;
  pageDown?: boolean;
  home?: boolean;
  end?: boolean;
  return?: boolean;
  escape?: boolean;
  ctrl?: boolean;
  meta?: boolean;
}

export type PickerResult = { state: PickerState } | { pick: number } | { close: true };

/** How far Page Up and Page Down go. */
const PAGE = 5;

/** Arrows move, Enter picks, Esc closes; no other key does anything, so that a slip of the hand picks nothing. */
export function pickerKey(state: PickerState, key: PickerKeys): PickerResult {
  const last = state.items.length - 1;
  const to = (index: number): PickerResult => ({ state: { ...state, index: Math.min(Math.max(index, 0), last) } });
  if (key.escape) return { close: true };
  if (key.return) return state.items.length > 0 ? { pick: state.index } : { close: true };
  if (key.upArrow) return to(state.index - 1);
  if (key.downArrow) return to(state.index + 1);
  if (key.pageUp) return to(state.index - PAGE);
  if (key.pageDown) return to(state.index + PAGE);
  if (key.home) return to(0);
  if (key.end) return to(last);
  return { state };
}

/** Rows of the list on screen at once: fewer on a short terminal, as with the input box. */
export function pickerRows(rows: number): number {
  return Math.max(2, Math.min(10, Math.floor(rows / 2) - 4));
}

export interface PickerView {
  title: string;
  rows: Array<{ label: string; detail: string; chosen: boolean }>;
  /** Items out of sight above and below. */
  above: number;
  below: number;
  note: string | null;
  hint: string;
  /** Rows the whole thing takes on screen, the gap above it included. */
  height: number;
  gap: boolean;
}

/**
 * What is drawn: the items around the chosen one, each cut to one row. Like
 * everything that changes on screen it has to stay shorter than the terminal,
 * so its height is known before it is drawn.
 */
export function pickerView(state: PickerState, columns: number, rows: number): PickerView {
  const most = pickerRows(rows);
  const from = Math.min(Math.max(0, state.index - Math.floor(most / 2)), Math.max(0, state.items.length - most));
  const shown = state.items.slice(from, from + most);
  // Two columns for the mark in front of each row.
  const room = Math.max(8, columns - 2);
  const drawn = shown.map((item, i) => {
    const detail = item.detail ? `  ${item.detail}` : "";
    // The detail is short and says what cannot be guessed; the label gives way to it.
    const label = clip(item.label, Math.max(8, room - width(detail)));
    return { label, detail: clip(detail, Math.max(0, room - width(label))), chosen: from + i === state.index };
  });
  const above = from;
  const below = state.items.length - from - shown.length;
  const gap = rows >= 12;
  // A terminal too short for the gaps has no row for the note either; the list itself comes first.
  const note = gap ? (state.note ?? null) : null;
  return {
    title: state.title,
    rows: drawn,
    above,
    below,
    note,
    hint: "↑ ↓ choose · Enter takes it · Esc closes",
    height: (gap ? 1 : 0) + 1 + drawn.length + (above > 0 ? 1 : 0) + (below > 0 ? 1 : 0) + (note ? 1 : 0) + 1,
    gap,
  };
}

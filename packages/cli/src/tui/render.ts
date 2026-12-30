import { visible, type AgentEvent, type Preview, type StopReason } from "@venicode/core";
import type { RetryNotice } from "@venicode/venice";
import { TAB, clip, hardWrap } from "./width.js";

/**
 * The TUI's model, kept apart from the rendering.
 *
 * Terminal UIs rot when their state lives inside components: this is a plain
 * reducer, so what the screen says can be asserted without a terminal, and
 * the React layer stays a projection of it.
 *
 * It is also the door. Text from the model, from a tool or from a file is
 * made visible here, once, on its way in: a terminal obeys an escape code
 * wherever it is printed, so nothing that could act on it is kept in the state.
 */
export interface ToolLine {
  kind: "tool";
  name: string;
  target: string;
  /** Shown instead of the target, when there is one. */
  label?: string;
  status: "running" | "ok" | "failed" | "denied";
  detail?: string;
  /** What a helper has looked at, for the call that sent one. */
  looked?: string[];
  /** The last lines a command printed, once it is over. */
  output?: string[];
  /** How many lines it printed above those. */
  earlier?: number;
  /** Lines a write or an edit added and took out. */
  stats?: ChangeStats;
  /** While a write runs: what it adds if the file turns out to be new. */
  ifNew?: ChangeStats;
}

export interface ChangeStats {
  added: number;
  removed: number;
}

export interface TextLine {
  kind: "text";
  text: string;
}

export interface NoteLine {
  kind: "note";
  text: string;
}

/** Something the user should not scroll past, e.g. a privacy tier change. */
export interface WarningLine {
  kind: "warning";
  text: string;
}

/** What the user typed, echoed into the scrollback so the session reads back. */
export interface UserLine {
  kind: "user";
  text: string;
}

/** What an approval is about: the diff, or the command. Stays on record above the answer. */
export interface ChangeLine {
  kind: "change";
  preview: Preview;
}

export type Line = ToolLine | TextLine | NoteLine | WarningLine | UserLine | ChangeLine;

export interface TuiState {
  /** Everything said and done, oldest first. See `settle` for what still moves. */
  done: Line[];
  /** The assistant text still arriving. */
  streaming: string;
  /** A carriage return at the end of what arrived, waiting to see whether a line feed follows. */
  held: string;
  /** The model is reasoning and has shown nothing yet. */
  thinking: boolean;
  turns: number;
  costUsd: number | null;
  balanceUsd: number | null;
  balanceDiem: number | null;
  /** Set once the run is over. */
  finished: null | StopReason;
  ledger: null | { before: number; after: number; summarised: number };
}

export const initialState: TuiState = {
  done: [],
  streaming: "",
  held: "",
  thinking: false,
  turns: 0,
  costUsd: null,
  balanceUsd: null,
  balanceDiem: null,
  finished: null,
  ledger: null,
};

export function reduce(state: TuiState, event: AgentEvent): TuiState {
  switch (event.type) {
    case "turn":
      return { ...state, turns: event.n };

    case "text": {
      const piece = cleanPiece(state.held, event.text);
      return { ...state, thinking: false, streaming: state.streaming + piece.text, held: piece.held };
    }

    case "thinking":
      return { ...state, thinking: true };

    case "retry":
      // The answer starts over, so the half that arrived is taken back.
      return {
        ...state,
        thinking: false,
        streaming: "",
        held: "",
        done: [...state.done, { kind: "note", text: visible(retryNote(event)) }],
      };

    case "nudge":
      return { ...append(state, { kind: "note", text: nudgeNote(event.why) }), thinking: false };

    // Something the agent did that the user did not ask for, said in passing.
    case "notice":
      return append(state, { kind: "note", text: event.text });

    case "usage":
      return { ...state, costUsd: event.costUsd, balanceUsd: event.balanceUsd ?? state.balanceUsd, balanceDiem: event.balanceDiem ?? state.balanceDiem };

    case "tool-start": {
      // Flush whatever the assistant said before it reached for a tool, so
      // the text settles above the tool line instead of jumping around it.
      const line: ToolLine = {
        kind: "tool",
        name: visible(event.name),
        target: visible(event.target),
        ...(event.label ? { label: visible(event.label) } : {}),
        status: "running",
        ...statsAtStart(event.name, event.input),
      };
      return { ...state, thinking: false, streaming: "", held: "", done: [...spoken(state), line] };
    }

    // A line is found again by its name and target as they were stored: made visible.
    case "tool-end": {
      const done = [...state.done];
      const index = lastRunning(done, visible(event.name), visible(event.target));
      if (index >= 0) {
        const line = done[index] as ToolLine;
        const { stats: counted, ifNew, ...rest } = line;
        const stats = event.ok ? statsAtEnd(event.name, event.result, counted, ifNew) : undefined;
        done[index] = {
          ...rest,
          status: line.status === "denied" ? "denied" : event.ok ? "ok" : "failed",
          ...(event.ok ? {} : { detail: firstLine(visible(event.result.slice(0, 400))) }),
          ...(event.ok && event.name === "bash" ? outputTail(event.result) : {}),
          ...(stats ? { stats } : {}),
        };
      }
      return { ...state, done };
    }

    case "helper": {
      const done = [...state.done];
      const index = lastRunning(done, "explore", visible(event.question));
      if (index < 0) return state;
      const line = done[index] as ToolLine;
      const look = visible(`${event.name} ${event.target || "."}`);
      if (!line.looked?.includes(look)) done[index] = { ...line, looked: [...(line.looked ?? []), look] };
      return { ...state, done };
    }

    case "permission": {
      if (event.decision !== "deny") return state;
      const done = [...state.done];
      const index = lastRunning(done, visible(event.name), visible(event.target));
      if (index >= 0) done[index] = { ...(done[index] as ToolLine), status: "denied" };
      return { ...state, done };
    }

    case "ledger":
      return {
        ...state,
        ledger: { before: event.before, after: event.after, summarised: event.summarised },
        done: [
          ...state.done,
          {
            kind: "note",
            text: ledgerNote(event),
          },
        ],
      };

    case "done": {
      // Nothing is running any more, whatever became of its last event.
      const over = state.done.map((line) =>
        line.kind === "tool" && line.status === "running" ? { ...line, status: "failed" as const, detail: "stopped" } : line,
      );
      const done: Line[] = spoken({ ...state, done: over });
      const why = stopNote(event.reason);
      if (why) done.push({ kind: "warning", text: why });
      return { ...state, thinking: false, streaming: "", held: "", done, finished: event.reason };
    }

    default:
      return state;
  }
}

/** How many lines of a command's output stay under its row. */
export const OUTPUT_ROWS = 5;
/** No row is kept longer than this; it is cut to the terminal's width when drawn. */
const OUTPUT_COLUMNS = 240;
/** As much of one line as is looked at: enough for the row it becomes, whatever it is made of. */
const OUTPUT_LINE = OUTPUT_COLUMNS * 8;

/**
 * The end of what a command printed: its last lines that say something, made
 * safe to show, and how many came before them. A command that printed nothing
 * gets no rows at all, so that the list of tool calls stays compact.
 */
export function outputTail(result: string, most = OUTPUT_ROWS): { output?: string[]; earlier?: number } {
  const said = (line: string): boolean => line.trim() !== "";
  // From the end backwards, so that a megabyte of output costs five lines of work.
  const last: string[] = [];
  for (let end = result.length; end > 0 && last.length < most; ) {
    const start = result.lastIndexOf("\n", end - 1) + 1;
    const line = result.slice(start, Math.min(end, start + OUTPUT_LINE)).replace(/\r$/, "");
    if (said(line)) last.unshift(line);
    end = start - 1;
  }
  if (last.length === 0 || (last.length === 1 && last[0] === "(no output)")) return {};
  const output = last.map((line) => clip(visible(line).trimEnd().replaceAll("\t", TAB), OUTPUT_COLUMNS));
  let all = 0;
  for (const line of result.split("\n")) if (said(line)) all++;
  const earlier = Math.max(0, all - output.length);
  return { output, ...(earlier > 0 ? { earlier } : {}) };
}

/** Text as lines, whichever line ending it has. A last line break does not begin another line. */
function linesOf(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Beyond this many pairs of lines the middle of a change is counted as replaced whole. */
const MOST_COMPARED = 4_000_000;

/**
 * How many lines a change adds and takes out, as a diff would count them:
 * what both texts share, in order, is neither.
 */
export function countChange(before: string, after: string): ChangeStats {
  let a = linesOf(before);
  let b = linesOf(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  a = a.slice(start, a.length - end);
  b = b.slice(start, b.length - end);
  if (a.length === 0 || b.length === 0 || a.length * b.length > MOST_COMPARED) return { added: b.length, removed: a.length };

  // The longest run of lines the two middles share, one row of the table at a time.
  let row = new Array<number>(b.length + 1).fill(0);
  for (const line of a) {
    const next = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) next[j] = line === b[j - 1] ? row[j - 1]! + 1 : Math.max(row[j]!, next[j - 1]!);
    row = next;
  }
  const shared = row[b.length]!;
  return { added: b.length - shared, removed: a.length - shared };
}

/**
 * What can be counted before the tool runs. An edit says what it takes out
 * and what it puts in. A write says only what the file will hold, which is
 * the whole count if there is no such file yet; whether there is, the tool's
 * answer will tell.
 */
function statsAtStart(name: string, input: unknown): { stats?: ChangeStats; ifNew?: ChangeStats } {
  if (typeof input !== "object" || input === null) return {};
  const { old_string: before, new_string: after, content } = input as Record<string, unknown>;
  if (name === "edit" && typeof before === "string" && typeof after === "string") return { stats: countChange(before, after) };
  if (name === "write" && typeof content === "string") return { ifNew: countChange("", content) };
  return {};
}

/**
 * The count once the tool has answered. Core's own words are read here: a
 * write that changed nothing has no count, a new file is all added lines, and
 * an edit made in several places counts once for each.
 */
function statsAtEnd(name: string, result: string, counted: ChangeStats | undefined, ifNew: ChangeStats | undefined): ChangeStats | undefined {
  if (name !== "write" && name !== "edit") return undefined;
  if (result.startsWith("No change")) return undefined;
  const places = name === "edit" ? /^Replaced (\d+) occurrence/.exec(result) : null;
  if (places && counted) return { added: counted.added * Number(places[1]), removed: counted.removed * Number(places[1]) };
  if (counted) return counted;
  return name === "write" && result.startsWith("Created ") ? ifNew : undefined;
}

/**
 * Give the call that is running its count, from somebody who knows it better
 * than its input says: the preview that was approved, or the file as it was.
 */
export function withStats(state: TuiState, name: string, target: string, stats: ChangeStats): TuiState {
  const done = [...state.done];
  const index = lastRunning(done, visible(name), visible(target));
  if (index < 0) return state;
  done[index] = { ...(done[index] as ToolLine), stats };
  return { ...state, done };
}

/**
 * One piece of the model's answer, made safe to show. A carriage return at
 * its very end waits for the next piece: with a line feed after it, it is half
 * of a Windows line ending and not a cursor movement to point out.
 */
export function cleanPiece(held: string, piece: string): { text: string; held: string } {
  const raw = held + piece;
  const wait = raw.endsWith("\r") ? "\r" : "";
  return { text: visible(wait ? raw.slice(0, -1) : raw, { prose: true }), held: wait };
}

/** The lines so far, with the answer that was still arriving settled under them. */
function spoken(state: TuiState): Line[] {
  const text = (state.streaming + visible(state.held)).trim();
  return text ? [...state.done, { kind: "text", text }] : [...state.done];
}

export function retryNote({ reason, delayMs, attempt, of }: RetryNotice): string {
  return `${reason}; trying again in ${Math.max(1, Math.round(delayMs / 1000))} s (${attempt} of ${of})`;
}

/** Said out loud, because it costs a request the user did not ask for. */
export function nudgeNote(why: Extract<AgentEvent, { type: "nudge" }>["why"]): string {
  switch (why) {
    case "cut-off":
      return "the answer was cut off at the length limit; carrying on";
    case "dropped":
      return "the connection dropped in the middle of the answer; carrying on from there";
    case "empty":
      return "the answer was empty; asking again";
    case "unchecked":
      return "code changed but nothing was run; asking for a check";
  }
}

/** Why a run ended before the model was done; null when there is nothing to say. */
export function stopNote(reason: StopReason): string | null {
  switch (reason) {
    case "max-turns":
      return "Stopped: turn limit reached.";
    case "cut-off":
      return "Stopped: the answer kept running into the model's length limit.";
    case "dropped":
      return "Stopped: the connection kept dropping in the middle of the answer. What arrived is kept; send \"continue\" to go on.";
    case "filtered":
      return "Stopped: a content filter on the model's side ended the answer. Another model may not have it.";
    case "budget":
      return "Stopped: this session has reached its spending limit. /budget or --max-cost raises it.";
    case "aborted":
      return "Interrupted.";
    case "stop":
      return null;
  }
}

/** Fractions of a cent matter when a turn costs less than one. */
export function dollars(usd: number): string {
  return `$${usd.toFixed(usd < 1 ? 4 : 2)}`;
}

function ledgerNote(event: {
  before: number;
  after: number;
  summarised: number;
  elided: number;
}): string {
  const what: string[] = [];
  if (event.summarised > 0) what.push(`folded ${event.summarised} older messages`);
  if (event.elided > 0) {
    what.push(`trimmed ${event.elided} oversized tool ${event.elided === 1 ? "result" : "results"}`);
  }
  return `ledger — ${what.join(" and ")} (${event.before} to ${event.after} tokens)`;
}

/**
 * The line an event belongs to. Parallel reads finish in any order, so the
 * name alone would mark the wrong file done; the target settles it, and the
 * name is the fallback for events that do not carry one.
 */
function lastRunning(lines: Line[], name: string, target?: string): number {
  let byName = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (line.kind !== "tool" || line.name !== name || line.status !== "running") continue;
    if (target === undefined || line.target === target) return i;
    if (byName < 0) byName = i;
  }
  return byName;
}

function firstLine(text: string): string {
  return clip(text.split("\n")[0]!, 120);
}

/** What Ctrl-C does, which depends on what is going on when it is pressed. */
export type CtrlC = "interrupt" | "quit" | "clear" | "warn";

/**
 * While a task runs, the first press stops it and a second one leaves. At the
 * prompt it is the key people press to get rid of a line, so it does that
 * first; on an empty line it asks to be pressed again, and `armed` says that
 * it was, a moment ago.
 */
export function ctrlC(now: { busy: boolean; interrupting: boolean; typed: boolean; armed: boolean }): CtrlC {
  if (now.busy) return now.interrupting ? "quit" : "interrupt";
  if (now.typed) return "clear";
  return now.armed ? "quit" : "warn";
}

/** `always` holds for the session; `forever` is also saved as a rule of the user's own. */
export type Answer = "yes" | "no" | "always" | "forever";

/** The answer a key gives to an approval prompt; null for a key that answers nothing. */
export function answerKey(input: string, key: { ctrl?: boolean; meta?: boolean; return?: boolean; escape?: boolean }): Answer | null {
  if (key.escape) return "no";
  // Ctrl-C belongs to the app, and a shortcut is not an answer.
  if (key.ctrl || key.meta) return null;
  if (key.return) return "yes";
  // The one answer where the case of the letter matters: the capital is the lasting one.
  if (input === "A") return "forever";
  switch (input.toLowerCase()) {
    case "y":
      return "yes";
    case "a":
      return "always";
    case "n":
      return "no";
    default:
      return null;
  }
}

/**
 * How long an approval prompt must have gone without a key before a key
 * answers it. A key that bounces, or the next letter of a sentence being typed
 * when the prompt appears, was not pressed at the prompt.
 */
export const APPROVAL_QUIET_MS = 400;

export function statusIcon(status: ToolLine["status"]): string {
  switch (status) {
    case "running":
      return "⋯";
    case "ok":
      return "✓";
    case "failed":
      return "✗";
    case "denied":
      return "⊘";
  }
}

/**
 * Split the lines into those that are final and those that may still change.
 *
 * Final ones are printed once into the terminal's own scrollback and cannot be
 * touched again, so a tool that is still running, and all that follows it, has
 * to wait below until it is done.
 */
export function settle(lines: Line[]): { settled: Line[]; live: Line[] } {
  const first = lines.findIndex((line) => line.kind === "tool" && line.status === "running");
  return first === -1 ? { settled: lines, live: [] } : { settled: lines.slice(0, first), live: lines.slice(first) };
}

/**
 * Put what is up for approval on record, above the tool line that asks. A
 * diff can be longer than the screen; in the scrollback it can be read, and it
 * is still there after the answer.
 */
export function showChange(state: TuiState, preview: Preview): TuiState {
  const { settled, live } = settle(state.done);
  return { ...state, done: [...settled, { kind: "change", preview }, ...live] };
}

/**
 * The end of a text, as much of it as fits in `rows` rows of `columns`.
 * Anything taller than the terminal makes ink wipe and redraw everything on
 * each frame; the whole text goes to the scrollback as soon as it is complete.
 *
 * Rows are counted in columns, not in characters of the string: a line of
 * Chinese is twice as wide as its length says. And the cut may fall inside a
 * line, at the start of one of its rows, because a paragraph can be longer
 * than the screen by itself.
 */
export function lastRows(text: string, rows: number, columns: number): string {
  const most = Math.max(1, rows);
  const room = Math.max(2, columns);
  const kept: string[] = [];
  let used = 0;
  let end = text.length;
  while (used < most) {
    const start = end === 0 ? 0 : text.lastIndexOf("\n", end - 1) + 1;
    // A line of a megabyte is not measured from its beginning for the sake of
    // its last rows. What is skipped is a whole number of rows, so the rows
    // that are left begin where they did before the last word arrived.
    const spare = end - start - most * room;
    const from = spare > 0 ? wholeFrom(text, start + Math.floor(spare / room) * room) : start;
    const wrapped = hardWrap(text.slice(from, end), room);
    const fit = wrapped.slice(-(most - used));
    kept.unshift(fit.join(""));
    used += fit.length;
    if (start === 0 || from > start || fit.length < wrapped.length) break;
    end = start - 1;
  }
  return kept.join("\n");
}

/** An offset moved on if it would otherwise fall between the two halves of a character. */
function wholeFrom(text: string, offset: number): number {
  const code = offset > 0 ? text.charCodeAt(offset) : 0;
  return code >= 0xdc00 && code <= 0xdfff ? offset + 1 : offset;
}

/** Put a line in the scrollback without an agent event behind it. */
export function append(state: TuiState, line: Line): TuiState {
  return { ...state, streaming: "", held: "", done: [...spoken(state), shown(line)] };
}

/**
 * A line of our own, made safe on its way in like everything else: a note can
 * quote a file name, an error from the network or the name of a model, and
 * what the user typed can hold whatever they pasted.
 */
function shown(line: Line): Line {
  switch (line.kind) {
    case "note":
    case "warning":
      return { ...line, text: visible(line.text) };
    case "user":
    case "text":
      return { ...line, text: visible(line.text, { prose: true }) };
    default:
      return line;
  }
}

/**
 * Ready for another task in the same session.
 *
 * The scrollback is kept — the user is still looking at it — while the
 * per-run counters go back to zero.
 */
export function readyForNext(state: TuiState): TuiState {
  return { ...state, streaming: "", held: "", turns: 0, finished: null };
}

import type { AgentEvent, Preview, StopReason } from "@venicode/core";
import type { RetryNotice } from "@venicode/venice";

/**
 * The TUI's model, kept apart from the rendering.
 *
 * Terminal UIs rot when their state lives inside components: this is a plain
 * reducer, so what the screen says can be asserted without a terminal, and
 * the React layer stays a projection of it.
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
  /** The model is reasoning and has shown nothing yet. */
  thinking: boolean;
  turns: number;
  costUsd: number | null;
  balanceUsd: number | null;
  /** Set once the run is over. */
  finished: null | StopReason;
  ledger: null | { before: number; after: number; summarised: number };
}

export const initialState: TuiState = {
  done: [],
  streaming: "",
  thinking: false,
  turns: 0,
  costUsd: null,
  balanceUsd: null,
  finished: null,
  ledger: null,
};

export function reduce(state: TuiState, event: AgentEvent): TuiState {
  switch (event.type) {
    case "turn":
      return { ...state, turns: event.n };

    case "text":
      return { ...state, thinking: false, streaming: state.streaming + event.text };

    case "thinking":
      return { ...state, thinking: true };

    case "retry":
      // The answer starts over, so the half that arrived is taken back.
      return {
        ...state,
        thinking: false,
        streaming: "",
        done: [...state.done, { kind: "note", text: retryNote(event) }],
      };

    case "nudge":
      return { ...append(state, { kind: "note", text: nudgeNote(event.why) }), thinking: false };

    case "usage":
      return { ...state, costUsd: event.costUsd, balanceUsd: event.balanceUsd ?? state.balanceUsd };

    case "tool-start": {
      // Flush whatever the assistant said before it reached for a tool, so
      // the text settles above the tool line instead of jumping around it.
      const done = state.streaming.trim()
        ? [...state.done, { kind: "text" as const, text: state.streaming.trim() }]
        : state.done;
      return {
        ...state,
        thinking: false,
        streaming: "",
        done: [...done, { kind: "tool", name: event.name, target: event.target, ...(event.label ? { label: event.label } : {}), status: "running" }],
      };
    }

    case "tool-end": {
      const done = [...state.done];
      const index = lastRunning(done, event.name, event.target);
      if (index >= 0) {
        const line = done[index] as ToolLine;
        done[index] = {
          ...line,
          status: line.status === "denied" ? "denied" : event.ok ? "ok" : "failed",
          ...(event.ok ? {} : { detail: firstLine(event.result) }),
        };
      }
      return { ...state, done };
    }

    case "helper": {
      const done = [...state.done];
      const index = lastRunning(done, "explore", event.question);
      if (index < 0) return state;
      const line = done[index] as ToolLine;
      const look = `${event.name} ${event.target || "."}`;
      if (!line.looked?.includes(look)) done[index] = { ...line, looked: [...(line.looked ?? []), look] };
      return { ...state, done };
    }

    case "permission": {
      if (event.decision !== "deny") return state;
      const done = [...state.done];
      const index = lastRunning(done, event.name, event.target);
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
      const done: Line[] = state.streaming.trim() ? [...over, { kind: "text", text: state.streaming.trim() }] : over;
      const why = stopNote(event.reason);
      if (why) done.push({ kind: "warning", text: why });
      return { ...state, thinking: false, streaming: "", done, finished: event.reason };
    }

    default:
      return state;
  }
}

export function retryNote({ reason, delayMs, attempt, of }: RetryNotice): string {
  return `${reason}; trying again in ${Math.max(1, Math.round(delayMs / 1000))} s (${attempt} of ${of})`;
}

/** Said out loud, because it costs a request the user did not ask for. */
export function nudgeNote(why: Extract<AgentEvent, { type: "nudge" }>["why"]): string {
  switch (why) {
    case "cut-off":
      return "the answer was cut off at the length limit; carrying on";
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
  return text.split("\n")[0]!.slice(0, 120);
}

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
 * The end of a text that would not fit on the screen. Anything taller than the
 * terminal makes ink wipe and redraw everything on each frame; the whole text
 * goes to the scrollback as soon as it is complete.
 */
export function lastRows(text: string, rows: number, columns: number): string {
  const lines = text.split("\n");
  let used = 0;
  let from = lines.length;
  while (from > 0) {
    used += Math.max(1, Math.ceil(lines[from - 1]!.length / Math.max(1, columns)));
    if (used > rows) break;
    from--;
  }
  return from === 0 ? text : lines.slice(Math.min(from, lines.length - 1)).join("\n");
}

/** Put a line in the scrollback without an agent event behind it. */
export function append(state: TuiState, line: Line): TuiState {
  const done = state.streaming.trim()
    ? [...state.done, { kind: "text" as const, text: state.streaming.trim() }, line]
    : [...state.done, line];
  return { ...state, streaming: "", done };
}

/**
 * Ready for another task in the same session.
 *
 * The scrollback is kept — the user is still looking at it — while the
 * per-run counters go back to zero.
 */
export function readyForNext(state: TuiState): TuiState {
  return { ...state, streaming: "", turns: 0, finished: null };
}

import type { AgentEvent } from "@veniceapp/core";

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
  status: "running" | "ok" | "failed" | "denied";
  detail?: string;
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

export type Line = ToolLine | TextLine | NoteLine | WarningLine | UserLine;

export interface TuiState {
  /** Finished lines. These scroll away and are never re-rendered. */
  done: Line[];
  /** The assistant text still arriving. */
  streaming: string;
  turns: number;
  /** Set once the run is over. */
  finished: null | "stop" | "max-turns" | "aborted";
  ledger: null | { before: number; after: number; summarised: number };
}

export const initialState: TuiState = {
  done: [],
  streaming: "",
  turns: 0,
  finished: null,
  ledger: null,
};

export function reduce(state: TuiState, event: AgentEvent): TuiState {
  switch (event.type) {
    case "turn":
      return { ...state, turns: event.n };

    case "text":
      return { ...state, streaming: state.streaming + event.text };

    case "tool-start": {
      // Flush whatever the assistant said before it reached for a tool, so
      // the text settles above the tool line instead of jumping around it.
      const done = state.streaming.trim()
        ? [...state.done, { kind: "text" as const, text: state.streaming.trim() }]
        : state.done;
      return {
        ...state,
        streaming: "",
        done: [...done, { kind: "tool", name: event.name, target: event.target, status: "running" }],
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
      const done = state.streaming.trim()
        ? [...state.done, { kind: "text" as const, text: state.streaming.trim() }]
        : state.done;
      return { ...state, streaming: "", done, finished: event.reason };
    }

    default:
      return state;
  }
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

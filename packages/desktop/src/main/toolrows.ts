import { describeUse, visible, type AgentEvent, type DiffLine } from "@venicode/core";
import type { Message, ToolCall } from "@venicode/venice";

/** What a write or an edit did, as far as the call's own arguments say. */
export interface ShownChange {
  diff: DiffLine[];
  stats: { added: number; removed: number };
}

/** A tool call as the window shows it: one row, and what opens under it. */
export interface ShownTool {
  role: "tool";
  name: string;
  target: string;
  /** null where the record holds no result: the task was cut off at this call. */
  ok: boolean | null;
  /** The first line of what a failed call returned. */
  error?: string;
  /** What the tool returned, cleaned and cut at `OUTPUT_CAP`. */
  output: string;
  /** How many characters of the output are not in `output`. */
  cut: number;
  change?: ShownChange;
}

/** A tool's output is for the model. The window shows the start of it, and says how much it left out. */
export const OUTPUT_CAP = 8000;
const TARGET_CAP = 400;
const CHANGE_LINES = 80;
/** Lines that are the same before and after, kept on each side of an edit. */
const AROUND = 2;

const isText = (value: unknown): value is string => typeof value === "string";

function cut(text: string, most: number): string {
  return text.length > most ? `${text.slice(0, most - 1)}…` : text;
}

/** What a tool returned, safe to show and no longer than the cap. */
export function shownOutput(result: unknown): { output: string; cut: number } {
  const text = isText(result) ? result : "";
  // Cut first: cleaning a few megabytes to show eight thousand characters is wasted work.
  const kept = text.slice(0, OUTPUT_CAP);
  return { output: visible(kept), cut: text.length - kept.length };
}

/** A call's arguments as they were recorded: JSON in a string, or whatever a foreign record holds. */
export function readArguments(recorded: unknown): Record<string, unknown> {
  try {
    const parsed: unknown = isText(recorded) ? JSON.parse(recorded) : recorded;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * What a call was aimed at, the way the agent names it while it runs: the
 * command, the path, the pattern. For a tool that is not ours, its arguments.
 */
export function shownTarget(name: string, input: Record<string, unknown>): string {
  const text = (key: string): string => (isText(input[key]) ? (input[key] as string) : "");
  let target: string;
  if (name === "bash") target = text("command");
  else if (name === "explore") target = text("task");
  else if (name === "fetch") target = text("url");
  else if (name === "search") target = text("query").trim();
  else if (name === "todo") target = "";
  else if (name === "grep" || name === "glob") {
    const where = text("path");
    target = where && where !== "." ? `${text("pattern")} in ${where}` : text("pattern");
  } else if (name === "read" || name === "write" || name === "edit") target = text("path");
  else target = Object.keys(input).length > 0 ? JSON.stringify(input) : "";
  return visible(cut(target, TARGET_CAP));
}

function lines(text: string): string[] {
  const all = text.replace(/\r\n/g, "\n").split("\n");
  // A file that ends with a line ending has no empty last line.
  if (all.length > 1 && all.at(-1) === "") all.pop();
  return all;
}

/**
 * The change a write or an edit asked for, from its arguments alone. The file
 * on disk has moved on since, so this is not a diff against it: an edit shows
 * the passage that was replaced and what replaced it, a write shows what was
 * written. Nothing for any other tool, or for arguments that are not text.
 */
export function recordedChange(name: string, input: Record<string, unknown>): ShownChange | null {
  const all: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  if (name === "write" && isText(input.content)) {
    for (const text of lines(input.content)) all.push({ kind: "add", text });
    added = all.length;
  } else if (name === "edit" && isText(input.old_string) && isText(input.new_string)) {
    const before = lines(input.old_string);
    const after = lines(input.new_string);
    let head = 0;
    while (head < before.length && head < after.length && before[head] === after[head]) head++;
    let tail = 0;
    while (tail < before.length - head && tail < after.length - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
    if (input.replace_all === true) all.push({ kind: "meta", text: "every place this passage stood" });
    for (const text of before.slice(Math.max(0, head - AROUND), head)) all.push({ kind: "ctx", text });
    for (const text of before.slice(head, before.length - tail)) all.push({ kind: "del", text });
    for (const text of after.slice(head, after.length - tail)) all.push({ kind: "add", text });
    for (const text of before.slice(before.length - tail, before.length - tail + AROUND)) all.push({ kind: "ctx", text });
    removed = before.length - tail - head;
    added = after.length - tail - head;
  } else {
    return null;
  }
  const shown = all.slice(0, CHANGE_LINES).map((line) => ({ kind: line.kind, text: visible(line.text) }));
  if (all.length > CHANGE_LINES) shown.push({ kind: "meta", text: `… ${all.length - CHANGE_LINES} more lines` });
  return { diff: shown, stats: { added, removed } };
}

/** The agent says "Error:" first when a call failed; nothing else in the record marks it. */
function failed(content: string): boolean {
  return content.startsWith("Error:");
}

/** One recorded call and the result recorded for it, as a row. */
export function toolRow(call: ToolCall, result: Message | undefined): ShownTool {
  const fn = (call as { function?: { name?: unknown; arguments?: unknown } } | null)?.function;
  const name = visible(cut(isText(fn?.name) ? fn.name : "?", 80));
  const input = readArguments(fn?.arguments);
  const content = isText(result?.content) ? result.content : null;
  const change = recordedChange(name, input);
  return {
    role: "tool",
    name,
    target: shownTarget(name, input),
    ok: content === null ? null : !failed(content),
    ...(content !== null && failed(content) ? { error: visible(cut(content.split("\n")[0] ?? "", 300)) } : {}),
    ...shownOutput(content),
    ...(change ? { change } : {}),
  };
}

/**
 * An event of the running task, as it goes to the window. A tool's arguments
 * and all of its output stay here: the window gets the same row a reopened
 * session shows, cleaned the same way and cut at the same length.
 */
export function eventForWindow(event: AgentEvent): unknown {
  if (event.type === "tool-start") {
    const input = readArguments(event.input);
    const change = recordedChange(event.name, input);
    // A search is shown by what it looked for. The agent's own label names the
    // project folder by its whole path when the search was in ".", so the row
    // is worded here, the same as for a session that is opened again.
    const label = event.label !== undefined ? shownTarget(event.name, input) || visible(cut(event.label, TARGET_CAP)) : undefined;
    return {
      type: event.type,
      name: visible(event.name),
      target: visible(event.target),
      ...(label !== undefined ? { label } : {}),
      ...(change ? { change } : {}),
    };
  }
  if (event.type === "tool-end") {
    return { type: event.type, name: visible(event.name), target: visible(event.target), ok: event.ok, ...shownOutput(event.result) };
  }
  if (event.type === "usage") return { ...event, usedText: event.used ? describeUse(event.used).join("\n") : "" };
  if (event.type === "helper") {
    return { ...event, question: visible(event.question), name: visible(event.name), target: visible(event.target) };
  }
  return event;
}

/// <reference lib="dom" />
import type { ShownChange, ShownTool } from "../main/toolrows.js";

/**
 * A tool call in the transcript: one row that says which tool, on what, and
 * what came of it; and under it, closed until it is asked for, the change the
 * call made and what the tool returned.
 *
 * The same nodes are built for a task that is running and for a session that
 * was opened again, from the same data: the main process cuts and cleans it
 * in both cases. Everything here goes in as text.
 */
export interface ToolResult {
  ok: boolean | null;
  error?: string;
  output: string;
  cut: number;
}

function span(doc: Document, className: string, text: string): HTMLElement {
  const el = doc.createElement("span");
  if (className) el.className = className;
  el.textContent = text;
  return el;
}

/** The row itself. The mark is empty until `markResult` says how the call ended. */
export function toolRow(doc: Document, name: string, target: string): HTMLElement {
  const row = doc.createElement("div");
  row.className = "tool";
  row.append(span(doc, "", "⏺"), span(doc, "name", name), span(doc, "target", target), span(doc, "mark", ""));
  return row;
}

/** ✓ or ✗ on the row; nothing where the record does not say. */
export function markResult(row: Element, ok: boolean | null): void {
  const mark = row.querySelector(".mark");
  if (!mark || ok === null) return;
  mark.textContent = ok ? "✓" : "✗";
  mark.className = ok ? "mark mark-ok" : "mark mark-fail";
}

function prefix(kind: string): string {
  return kind === "add" ? "+" : kind === "del" ? "-" : kind === "ctx" ? " " : "";
}

/** How much of the output was left out, in words; empty when all of it shows. */
export function cutNote(cut: number): string {
  return cut > 0 ? `${cut.toLocaleString("en-US")} more ${cut === 1 ? "character is" : "characters are"} not shown here. The session's record holds all of it.` : "";
}

/**
 * What opens under a row: the change, then the output. Null when there is
 * neither, so the row gets no button that would open nothing.
 */
export function toolDetail(doc: Document, change: ShownChange | undefined, result: Pick<ToolResult, "output" | "cut">): HTMLElement | null {
  if (!change && !result.output && result.cut === 0) return null;
  const detail = doc.createElement("div");
  detail.className = "tool-detail";
  detail.hidden = true;
  if (change) {
    const stats = doc.createElement("div");
    stats.className = "tool-stats";
    stats.textContent = `+${change.stats.added} −${change.stats.removed}, as the call asked for it`;
    const pre = doc.createElement("pre");
    pre.className = "tool-change";
    for (const line of change.diff) pre.append(span(doc, line.kind, `${prefix(line.kind)}${line.text}\n`));
    detail.append(stats, pre);
  }
  if (result.output) {
    const pre = doc.createElement("pre");
    pre.className = "tool-output";
    pre.textContent = result.output;
    detail.append(pre);
  }
  if (result.cut > 0) {
    const more = doc.createElement("p");
    more.className = "tool-cut";
    more.textContent = cutNote(result.cut);
    detail.append(more);
  }
  return detail;
}

/**
 * Give the row the button that opens and closes `detail`. A button, so the
 * keyboard reaches it; a click anywhere on the row does the same.
 */
export function addToggle(doc: Document, row: HTMLElement, detail: HTMLElement, name: string, onToggle: (change: () => void) => void = (change) => change()): void {
  const button = doc.createElement("button");
  button.type = "button";
  button.className = "tool-more";
  const show = (open: boolean): void => {
    detail.hidden = !open;
    button.textContent = open ? "hide" : "show";
    button.setAttribute("aria-expanded", String(open));
    button.setAttribute("aria-label", `${open ? "Hide" : "Show"} what ${name} did and returned`);
  };
  show(false);
  const toggle = (event: Event): void => {
    event.stopPropagation();
    onToggle(() => show(detail.hidden));
  };
  button.addEventListener("click", toggle);
  row.addEventListener("click", toggle);
  row.classList.add("has-detail");
  row.append(button);
}

/**
 * A recorded call, whole: its row, the first line of its failure if it
 * failed, and what opens under it. In the order they go into the transcript.
 */
export function recordedTool(doc: Document, tool: ShownTool, onToggle?: (change: () => void) => void): HTMLElement[] {
  const row = toolRow(doc, tool.name, tool.target);
  markResult(row, tool.ok);
  const nodes = [row];
  if (tool.ok === null) {
    row.classList.add("unanswered");
    row.title = "The record holds no result for this call: the task ended here.";
  }
  if (tool.error) {
    const error = doc.createElement("div");
    error.className = "tool-error";
    error.textContent = tool.error;
    nodes.push(error);
  }
  const detail = toolDetail(doc, tool.change, tool);
  if (detail) {
    addToggle(doc, row, detail, tool.name, onToggle);
    nodes.push(detail);
  }
  return nodes;
}

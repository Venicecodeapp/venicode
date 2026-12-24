import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { defineTool, ToolError } from "./types.js";
import { resolvePath } from "./paths.js";
import { fingerprint } from "./text.js";

/**
 * Jupyter notebooks. On disk one is JSON in which every line of code is a
 * quoted string and every picture a page of base64; a model that reads or
 * edits that as text wastes its window and breaks the file. So a notebook is
 * read as its cells, and changed a cell at a time.
 */
interface Cell {
  cell_type: string;
  source: string | string[];
  metadata?: Record<string, unknown>;
  outputs?: unknown[];
  execution_count?: number | null;
  [key: string]: unknown;
}

interface Notebook {
  cells: Cell[];
  [key: string]: unknown;
}

const MAX_OUTPUT_CHARS = 1_500;
const MAX_CELL_CHARS = 20_000;

export function isNotebookPath(path: string): boolean {
  return /\.ipynb$/i.test(path);
}

/** The notebook in the file, or null when it is not one. */
export function parseNotebook(text: string): Notebook | null {
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, "")) as Notebook;
    return parsed && typeof parsed === "object" && Array.isArray(parsed.cells) ? parsed : null;
  } catch {
    return null;
  }
}

const sourceOf = (cell: Cell): string => (Array.isArray(cell.source) ? cell.source.join("") : String(cell.source ?? ""));

/** Notebooks keep a cell as a list of lines, each but the last ending in a line break. */
const asLines = (source: string): string[] => (source === "" ? [] : source.split(/(?<=\n)/));

function outputText(output: unknown): string {
  const o = (output ?? {}) as { output_type?: string; text?: unknown; data?: Record<string, unknown>; ename?: string; evalue?: string };
  const join = (value: unknown): string => (Array.isArray(value) ? value.join("") : typeof value === "string" ? value : "");
  if (o.output_type === "stream") return join(o.text);
  if (o.output_type === "error") return `${o.ename ?? "Error"}: ${o.evalue ?? ""}`;
  if (o.data) {
    if (o.data["text/plain"] !== undefined) return join(o.data["text/plain"]);
    const kinds = Object.keys(o.data);
    if (kinds.length > 0) return `[${kinds.join(", ")}]`;
  }
  return "";
}

/** The cells as text: what kind each is, its source, and a little of what it printed. */
export function renderNotebook(notebook: Notebook, from = 1, count = Infinity): string {
  const parts: string[] = [];
  const cells = notebook.cells;
  const end = Math.min(cells.length, from - 1 + count);
  for (let i = from - 1; i < end; i++) {
    const cell = cells[i]!;
    const source = sourceOf(cell);
    const shown = source.length > MAX_CELL_CHARS ? `${source.slice(0, MAX_CELL_CHARS)}\n… ${source.length - MAX_CELL_CHARS} more characters` : source;
    let part = `--- cell ${i + 1} (${cell.cell_type}) ---\n${shown}`;
    const printed = (cell.outputs ?? []).map((output) => outputText(output).trim()).filter(Boolean).join("\n");
    if (printed) {
      part += `\n--- its output ---\n${printed.length > MAX_OUTPUT_CHARS ? `${printed.slice(0, MAX_OUTPUT_CHARS)}\n… cut` : printed}`;
    }
    parts.push(part);
  }
  const rest = cells.length - end;
  const head = `Notebook with ${cells.length} cell${cells.length === 1 ? "" : "s"}. Change it with the notebook tool, a cell at a time.`;
  return [head, ...parts, ...(rest > 0 ? [`… ${rest} more cells. Use offset ${end + 1} to continue.`] : [])].join("\n\n");
}

export interface NotebookChange {
  action: "replace" | "insert" | "delete";
  cell: number;
  source?: string | undefined;
  kind?: "code" | "markdown" | undefined;
}

/** The notebook file with one cell changed, as it would be written. */
export function changeNotebook(text: string, path: string, change: NotebookChange): { text: string; said: string } {
  const notebook = parseNotebook(text);
  if (!notebook) throw new ToolError(`${path} is not a notebook that can be read`, "It may be damaged. Look at it with read.");
  const { cells } = notebook;
  const n = change.cell;
  const most = change.action === "insert" ? cells.length + 1 : cells.length;
  if (n < 1 || n > most) {
    throw new ToolError(`There is no cell ${n} in ${path}`, `It has ${cells.length} cell${cells.length === 1 ? "" : "s"}${change.action === "insert" ? `; insert takes 1 to ${most}` : ""}.`);
  }
  if (change.action !== "delete" && typeof change.source !== "string") {
    throw new ToolError(`${change.action} needs the cell's source`);
  }

  let said: string;
  if (change.action === "delete") {
    cells.splice(n - 1, 1);
    said = `Deleted cell ${n} of ${path}. The cells after it moved up by one.`;
  } else if (change.action === "insert") {
    const kind = change.kind ?? "code";
    const cell: Cell = { cell_type: kind, metadata: {}, source: asLines(change.source!) };
    if (kind === "code") Object.assign(cell, { execution_count: null, outputs: [] });
    cells.splice(n - 1, 0, cell);
    said = `Inserted a ${kind} cell as cell ${n} of ${path}. The cells from there on moved down by one.`;
  } else {
    const cell = cells[n - 1]!;
    if (change.kind && change.kind !== cell.cell_type) {
      cell.cell_type = change.kind;
      if (change.kind === "code") Object.assign(cell, { execution_count: null, outputs: [] });
      else {
        delete cell.outputs;
        delete cell.execution_count;
      }
    }
    cell.source = asLines(change.source!);
    // What it printed belonged to the old source.
    if (cell.cell_type === "code") Object.assign(cell, { execution_count: null, outputs: [] });
    said = `Replaced cell ${n} of ${path}.${cell.cell_type === "code" ? " Its old output was cleared; it has not been run." : ""}`;
  }

  // The indent notebooks are written with, so the change is small in a diff.
  const indent = /^\{\r?\n( +)"/.exec(text)?.[1]?.length ?? 1;
  return { text: `${JSON.stringify(notebook, null, indent)}\n`, said };
}

/** The text a change is shown against: the cells as read prints them. */
export function notebookView(text: string): string {
  const notebook = parseNotebook(text);
  return notebook ? notebook.cells.map((cell, i) => `--- cell ${i + 1} (${cell.cell_type}) ---\n${sourceOf(cell)}`).join("\n\n") + "\n" : text;
}

export const notebookTool = defineTool({
  name: "notebook",
  description:
    "Change one cell of a Jupyter notebook (.ipynb): replace its source, insert a new cell before a position, or delete one. " +
    "Cells are numbered from 1 as read shows them. Read the notebook first. It does not run anything.",
  mutates: true,
  schema: z.object({
    path: z.string(),
    action: z.enum(["replace", "insert", "delete"]),
    cell: z.number().int().min(1).describe("The cell's number, from 1. For insert, the number the new cell gets"),
    source: z.string().optional().describe("The cell's whole new text"),
    kind: z.enum(["code", "markdown"]).optional().describe("For insert; code when left out"),
  }),
  async execute({ path, action, cell, source, kind }, ctx) {
    const abs = resolvePath(ctx.cwd, path);
    if (!isNotebookPath(path)) throw new ToolError(`${path} is not a notebook`, "Use edit for other files.");
    if (!ctx.readFiles.has(abs)) {
      throw new ToolError(`${path} has not been read this session`, "Call read on it first, to see its cells and their numbers.");
    }
    let text: string;
    try {
      text = await readFile(abs, "utf8");
    } catch {
      throw new ToolError(`File not found: ${path}`);
    }
    const seen = ctx.seen?.get(abs);
    if (seen !== undefined && seen !== fingerprint(text)) {
      throw new ToolError(`${path} has changed since you read it`, "Read it again: the cell numbers may have moved.");
    }
    const changed = changeNotebook(text, path, { action, cell, source, kind });
    await ctx.changes?.record(abs, changed.text);
    await writeFile(abs, changed.text, "utf8");
    ctx.seen?.set(abs, fingerprint(changed.text));
    return changed.said;
  },
});

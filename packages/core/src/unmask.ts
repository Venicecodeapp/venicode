import { readFile } from "node:fs/promises";
import { structuredPatch } from "diff";
import { resolvePath, displayPath } from "./tools/paths.js";
import { addressOf } from "./tools/fetch.js";
import { keepLineEndings } from "./tools/text.js";
import { applyEdits, editsOf } from "./tools/edit.js";
import { changeNotebook, notebookView, type NotebookChange } from "./tools/notebook.js";
import { visible } from "./visible.js";

export type DiffKind = "add" | "del" | "ctx" | "hunk" | "meta";

export interface DiffLine {
  kind: DiffKind;
  text: string;
}

export interface Preview {
  /** What the user is being asked to allow. */
  title: string;
  /** A diff for file changes; empty for everything else. */
  diff: DiffLine[];
  /** Plain text shown when there is no diff (shell commands, unknown tools). */
  body: string;
  stats: { added: number; removed: number };
}

const CONTEXT_LINES = 3;
const MAX_DIFF_LINES = 120;

/**
 * unmask — show the agent's face before it acts.
 *
 * Builds the preview the user approves against. Nothing that changes the
 * world should reach them as "write: src/app.ts?" with no visible content:
 * an approval you cannot inspect is not consent.
 */
export async function buildPreview(tool: string, input: unknown, cwd: string): Promise<Preview> {
  const preview = await describe(tool, input, cwd);
  // Everything in it came from the model or from a file. It is shown as it is
  // written, never as a terminal would act on it.
  return {
    title: visible(preview.title),
    body: visible(preview.body),
    diff: preview.diff.map((line) => ({ kind: line.kind, text: visible(line.text) })),
    stats: preview.stats,
  };
}

async function describe(tool: string, input: unknown, cwd: string): Promise<Preview> {
  const data = (input ?? {}) as Record<string, unknown>;

  if (tool === "bash") {
    const command = String(data.command ?? "");
    return { title: `run: ${command}`, diff: [], body: command, stats: { added: 0, removed: 0 } };
  }

  if (tool === "fetch") {
    const address = addressOf(data.url);
    return { title: `fetch ${address}`, diff: [], body: address, stats: { added: 0, removed: 0 } };
  }

  if (tool === "search") {
    const query = String(data.query ?? "");
    return {
      title: `search the web for: ${query}`,
      diff: [],
      body: `${query}\n\nThese words go to Venice and on to Brave Search, as plain text.`,
      stats: { added: 0, removed: 0 },
    };
  }

  if (tool === "write" && typeof data.path === "string" && typeof data.content === "string") {
    const rel = displayPath(cwd, resolvePath(cwd, data.path));
    const before = await readIfExists(resolvePath(cwd, data.path));
    return {
      title: before === null ? `create ${rel}` : `replace ${rel}`,
      ...render(rel, before ?? "", before === null ? data.content : keepLineEndings(before, data.content)),
    };
  }

  if (tool === "edit" && typeof data.path === "string" && editsOf(data).length > 0) {
    const abs = resolvePath(cwd, data.path);
    const rel = displayPath(cwd, abs);
    const before = await readIfExists(abs);
    if (before === null) {
      return { title: `edit ${rel}`, diff: [], body: "(file not found)", stats: { added: 0, removed: 0 } };
    }
    const edits = editsOf(data);
    let after: string;
    try {
      after = applyEdits(before, rel, edits).text;
    } catch (err) {
      // The call will fail the same way and change nothing; say so in place of a diff.
      return { title: `edit ${rel}`, diff: [], body: `(no change: ${(err as Error).message})`, stats: { added: 0, removed: 0 } };
    }
    return { title: edits.length > 1 ? `edit ${rel} (${edits.length} changes)` : `edit ${rel}`, ...render(rel, before, after) };
  }

  if (tool === "notebook" && typeof data.path === "string") {
    const abs = resolvePath(cwd, data.path);
    const rel = displayPath(cwd, abs);
    const before = await readIfExists(abs);
    const title = `${String(data.action ?? "change")} cell ${String(data.cell ?? "?")} of ${rel}`;
    if (before === null) return { title, diff: [], body: "(file not found)", stats: { added: 0, removed: 0 } };
    try {
      const after = changeNotebook(before, rel, data as unknown as NotebookChange).text;
      return { title, ...render(rel, notebookView(before), notebookView(after)) };
    } catch (err) {
      return { title, diff: [], body: `(no change: ${(err as Error).message})`, stats: { added: 0, removed: 0 } };
    }
  }

  return {
    title: tool,
    diff: [],
    body: JSON.stringify(data, null, 2),
    stats: { added: 0, removed: 0 },
  };
}

function render(path: string, before: string, after: string): Omit<Preview, "title"> {
  if (before === after) {
    return { diff: [], body: "(no change)", stats: { added: 0, removed: 0 } };
  }

  const patch = structuredPatch(path, path, before, after, "", "", { context: CONTEXT_LINES });
  const lines: DiffLine[] = [];
  let added = 0;
  let removed = 0;

  for (const hunk of patch.hunks) {
    lines.push({
      kind: "hunk",
      text: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
    });
    for (const raw of hunk.lines) {
      const marker = raw[0];
      const text = raw.slice(1).replace(/\r$/, "");
      if (marker === "+") {
        added++;
        lines.push({ kind: "add", text });
      } else if (marker === "-") {
        removed++;
        lines.push({ kind: "del", text });
      } else if (marker === "\\") {
        // "\ No newline at end of file" — noise in an approval prompt.
        continue;
      } else {
        lines.push({ kind: "ctx", text });
      }
    }
  }

  // A 4000-line diff in a terminal prompt is not reviewable; it just trains
  // the user to hit yes. Truncate and say so.
  const shown = lines.length > MAX_DIFF_LINES ? lines.slice(0, MAX_DIFF_LINES) : lines;
  if (lines.length > MAX_DIFF_LINES) {
    shown.push({ kind: "meta", text: `… ${lines.length - MAX_DIFF_LINES} more diff lines` });
  }

  return { diff: shown, body: "", stats: { added, removed } };
}

async function readIfExists(abs: string): Promise<string | null> {
  try {
    return await readFile(abs, "utf8");
  } catch {
    return null;
  }
}

/** Plain-text rendering, for logs and tests. */
export function formatPreview(preview: Preview): string {
  if (preview.diff.length === 0) return preview.body;
  return preview.diff
    .map((l) => {
      switch (l.kind) {
        case "add": return `+${l.text}`;
        case "del": return `-${l.text}`;
        case "hunk": return l.text;
        case "meta": return l.text;
        default: return ` ${l.text}`;
      }
    })
    .join("\n");
}

import { createReadStream } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { z } from "zod";
import { defineTool, ToolError } from "./types.js";
import { resolvePath } from "./paths.js";
import { fingerprint, numbered } from "./text.js";
import { isNotebookPath, parseNotebook, renderNotebook } from "./notebook.js";

const MAX_LINES = 2000;
const MAX_LINE_CHARS = 2000;
const MAX_BYTES = 5 * 1024 * 1024;

export const readTool = defineTool({
  name: "read",
  description:
    "Read a file from the filesystem. Returns numbered lines. " +
    "Use offset/limit for large files. Always read a file before editing it. " +
    "A Jupyter notebook (.ipynb) comes back as its numbered cells.",
  mutates: false,
  schema: z.object({
    path: z.string().describe("File path, absolute or relative to the working directory"),
    offset: z.number().int().min(1).optional().describe("1-based line to start at"),
    limit: z.number().int().min(1).optional().describe("How many lines to read"),
  }),
  async execute({ path, offset, limit }, ctx) {
    const abs = resolvePath(ctx.cwd, path);

    let info;
    try {
      info = await stat(abs);
    } catch {
      throw new ToolError(`File not found: ${path}`, "Use glob to find the right path.");
    }
    if (info.isDirectory()) {
      throw new ToolError(`${path} is a directory`, "Use glob to list its contents.");
    }
    if (info.size > MAX_BYTES) {
      if (offset === undefined && limit === undefined) {
        throw new ToolError(
          `File is ${(info.size / 1e6).toFixed(1)}MB, too large to read whole`,
          "Pass offset and limit to read a slice.",
        );
      }
      // The hint above promised a slice would work, so it must: stream the
      // file and stop at the last line asked for, without loading it all.
      const out = await readSlice(abs, path, offset ?? 1, Math.min(limit ?? MAX_LINES, MAX_LINES));
      ctx.readFiles.add(abs);
      return out;
    }

    const buf = await readFile(abs);
    if (buf.subarray(0, 8192).includes(0)) {
      throw new ToolError(`${path} looks like a binary file`);
    }

    // Mark as read BEFORE returning: edit depends on this.
    ctx.readFiles.add(abs);

    const text = buf.toString("utf8");
    ctx.seen?.set(abs, fingerprint(text));
    if (text === "") return `(${path} is empty)`;

    // A notebook is read as its cells; offset and limit count cells there.
    const notebook = isNotebookPath(path) ? parseNotebook(text) : null;
    if (notebook) {
      if ((offset ?? 1) > Math.max(1, notebook.cells.length)) {
        throw new ToolError(`offset ${offset} is past the end of ${path} (${notebook.cells.length} cells)`);
      }
      return renderNotebook(notebook, offset ?? 1, limit ?? 200);
    }

    const all = text.split(/\r?\n/);
    const start = (offset ?? 1) - 1;
    if (start >= all.length) {
      throw new ToolError(
        `offset ${offset} is past the end of ${path} (${all.length} lines)`,
      );
    }
    const take = Math.min(limit ?? MAX_LINES, MAX_LINES);
    const slice = all.slice(start, start + take);

    const body = numbered(slice, start, MAX_LINE_CHARS);

    const rest = all.length - (start + slice.length);
    return rest > 0 ? `${body}\n\n… ${rest} more lines. Use offset to continue.` : body;
  },
});

async function readSlice(abs: string, shown: string, offset: number, take: number): Promise<string> {
  const handle = await open(abs, "r");
  try {
    const head = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    if (head.subarray(0, bytesRead).includes(0)) throw new ToolError(`${shown} looks like a binary file`);
  } finally {
    await handle.close();
  }

  const start = offset - 1;
  const lines: string[] = [];
  let n = 0;
  let more = false;
  const stream = createReadStream(abs, { encoding: "utf8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (n >= start + take) {
        more = true;
        break;
      }
      if (n >= start) lines.push(line);
      n++;
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  if (lines.length === 0) throw new ToolError(`offset ${offset} is past the end of ${shown} (${n} lines)`);
  const body = numbered(lines, start, MAX_LINE_CHARS);
  return more ? `${body}\n\n… more lines follow. Use offset ${start + lines.length + 1} to continue.` : body;
}


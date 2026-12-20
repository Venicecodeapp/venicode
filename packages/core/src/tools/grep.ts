import { readFile } from "node:fs/promises";
import picomatch from "picomatch";
import { z } from "zod";
import { defineTool, ToolError } from "./types.js";
import { resolvePath } from "./paths.js";
import { walk } from "./walk.js";

const MAX_MATCHES = 200;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

export const grepTool = defineTool({
  name: "grep",
  description:
    "Search file contents with a regular expression. " +
    "Returns matching lines with their file and line number.",
  mutates: false,
  schema: z.object({
    pattern: z.string().describe("Regular expression"),
    path: z.string().optional().describe("Directory to search; defaults to the working directory"),
    glob: z.string().optional().describe("Only search files matching this glob, e.g. **/*.ts"),
    ignore_case: z.boolean().optional(),
    files_only: z.boolean().optional().describe("List matching file paths instead of lines"),
  }),
  async execute({ pattern, path, glob, ignore_case, files_only }, ctx) {
    let re: RegExp;
    try {
      re = new RegExp(pattern, ignore_case ? "i" : "");
    } catch (err) {
      throw new ToolError(`Invalid regular expression: ${(err as Error).message}`);
    }

    const root = path ? resolvePath(ctx.cwd, path) : ctx.cwd;
    const matchFile = glob ? picomatch(glob, { dot: true }) : () => true;
    // Skip secrets file by file. The charter approved the directory; it never
    // saw .env.local inside it.
    const entries = (await walk(root)).filter((e) => matchFile(e.rel) && !ctx.isSecret?.(e.abs));

    const lines: string[] = [];
    const files: string[] = [];

    for (const entry of entries) {
      if (lines.length >= MAX_MATCHES) break;
      let text: string;
      try {
        const buf = await readFile(entry.abs);
        if (buf.length > MAX_FILE_BYTES || buf.subarray(0, 8192).includes(0)) continue;
        text = buf.toString("utf8");
      } catch {
        continue;
      }
      if (!re.test(text)) continue;
      files.push(entry.rel);
      if (files_only) continue;

      const split = text.split("\n");
      for (let i = 0; i < split.length && lines.length < MAX_MATCHES; i++) {
        const line = split[i]!;
        if (re.test(line)) {
          lines.push(`${entry.rel}:${i + 1}: ${line.trim().slice(0, 300)}`);
        }
      }
    }

    if (files_only) {
      return files.length === 0 ? `No files contain /${pattern}/` : files.join("\n");
    }
    if (lines.length === 0) return `No matches for /${pattern}/`;
    const capped = lines.length >= MAX_MATCHES ? `\n… stopped at ${MAX_MATCHES} matches` : "";
    return lines.join("\n") + capped;
  },
});

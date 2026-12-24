import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { defineTool, ToolError } from "./types.js";
import { resolvePath } from "./paths.js";
import { fingerprint, keepLineEndings } from "./text.js";

export const writeTool = defineTool({
  name: "write",
  description:
    "Write a file, creating it or replacing its entire contents. " +
    "To change part of an existing file use edit instead.",
  mutates: true,
  schema: z.object({
    path: z.string().describe("File path, absolute or relative to the working directory"),
    content: z.string().describe("The complete file contents"),
  }),
  async execute({ path, content }, ctx) {
    const abs = resolvePath(ctx.cwd, path);

    let existing: string | null = null;
    try {
      existing = await readFile(abs, "utf8");
    } catch {
      existing = null;
    }

    if (existing !== null && !ctx.readFiles.has(abs)) {
      throw new ToolError(
        `${path} already exists and has not been read this session`,
        "Read it first so you do not discard work you have not seen.",
      );
    }
    const seen = ctx.seen?.get(abs);
    if (existing !== null && seen !== undefined && seen !== fingerprint(existing)) {
      throw new ToolError(
        `${path} has changed since you read it`,
        "Somebody else, or a command, wrote to it. Read it again so you do not discard that.",
      );
    }
    const text = existing === null ? content : keepLineEndings(existing, content);
    if (existing === text) return `No change: ${path} already has this content.`;

    await ctx.changes?.record(abs, text);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, text, "utf8");
    ctx.readFiles.add(abs);
    ctx.seen?.set(abs, fingerprint(text));

    const lines = content === "" ? 0 : content.replace(/\n$/, "").split("\n").length;
    return existing === null
      ? `Created ${path} (${lines} lines).`
      : `Replaced ${path} (${lines} lines).`;
  },
});

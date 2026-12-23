import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { defineTool, ToolError } from "./types.js";
import { resolvePath } from "./paths.js";
import { around, closest, fingerprint, replacePassage } from "./text.js";

export const editTool = defineTool({
  name: "edit",
  description:
    "Replace an exact string in a file. The old_string must appear exactly once " +
    "unless replace_all is set. Read the file first, and leave out the line numbers read shows.",
  mutates: true,
  schema: z.object({
    path: z.string(),
    old_string: z.string().describe("Exact text to replace, including indentation"),
    new_string: z.string().describe("Text to put in its place"),
    replace_all: z.boolean().optional().describe("Replace every occurrence"),
  }),
  async execute({ path, old_string, new_string, replace_all }, ctx) {
    const abs = resolvePath(ctx.cwd, path);

    if (old_string === new_string) {
      throw new ToolError("old_string and new_string are identical — nothing to do");
    }
    if (!ctx.readFiles.has(abs)) {
      throw new ToolError(
        `${path} has not been read this session`,
        "Call read on it first. Editing a file you have not seen loses work.",
      );
    }

    let text: string;
    try {
      text = await readFile(abs, "utf8");
    } catch {
      throw new ToolError(`File not found: ${path}`);
    }

    const { text: updated, count, at, inserted } = replacePassage(text, old_string, new_string, replace_all === true);
    if (count === 0) {
      if (old_string === "") {
        throw new ToolError("old_string is empty", "Name the text to replace, or use write for a whole file.");
      }
      const near = closest(text, old_string);
      throw new ToolError(
        `old_string not found in ${path}`,
        !near
          ? "Nothing in the file is close to it. Read the file again."
          : near.exceptSpaces
            ? `It differs only in spaces or tabs. The file has:\n${near.shown}`
            : `The closest lines in the file are:\n${near.shown}`,
      );
    }
    if (count > 1 && !replace_all) {
      throw new ToolError(
        `old_string appears ${count} times in ${path}`,
        "Include more surrounding context to make it unique, or set replace_all.",
      );
    }

    await ctx.changes?.record(abs, updated);
    await writeFile(abs, updated, "utf8");
    ctx.seen?.set(abs, fingerprint(updated));
    return replace_all ? `Replaced ${count} occurrence(s) in ${path}.` : `Edited ${path}. It now reads:\n${around(updated, at, inserted)}`;
  },
});

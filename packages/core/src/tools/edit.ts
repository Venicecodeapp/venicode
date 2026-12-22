import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { defineTool, ToolError } from "./types.js";
import { resolvePath } from "./paths.js";

export const editTool = defineTool({
  name: "edit",
  description:
    "Replace an exact string in a file. The old_string must appear exactly once " +
    "unless replace_all is set. Read the file first.",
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

    const count = occurrences(text, old_string);
    if (count === 0) {
      throw new ToolError(
        `old_string not found in ${path}`,
        "Read the file again — whitespace and indentation must match exactly.",
      );
    }
    if (count > 1 && !replace_all) {
      throw new ToolError(
        `old_string appears ${count} times in ${path}`,
        "Include more surrounding context to make it unique, or set replace_all.",
      );
    }

    const updated = replace_all
      ? text.split(old_string).join(new_string)
      : text.replace(old_string, () => new_string); // a function, so "$&" or "$1" in new code is written as typed

    await ctx.changes?.record(abs, updated);
    await writeFile(abs, updated, "utf8");
    return replace_all
      ? `Replaced ${count} occurrence(s) in ${path}.`
      : `Edited ${path}.`;
  },
});

function occurrences(haystack: string, needle: string): number {
  if (needle === "") return 0;
  let n = 0;
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    n++;
    i = haystack.indexOf(needle, i + needle.length);
  }
  return n;
}

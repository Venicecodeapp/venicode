import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { defineTool, ToolError } from "./types.js";
import { resolvePath } from "./paths.js";
import { around, closest, fingerprint, replacePassage } from "./text.js";

export interface OneEdit {
  old_string: string;
  new_string: string;
  replace_all?: boolean | undefined;
}

/** The changes a call asks for: the one named at the top, or the list. */
export function editsOf(input: { old_string?: unknown; new_string?: unknown; replace_all?: unknown; edits?: unknown }): OneEdit[] {
  if (Array.isArray(input.edits) && input.edits.length > 0) {
    return input.edits.filter(
      (e): e is OneEdit => typeof e === "object" && e !== null && typeof (e as OneEdit).old_string === "string" && typeof (e as OneEdit).new_string === "string",
    );
  }
  if (typeof input.old_string === "string" && typeof input.new_string === "string") {
    return [{ old_string: input.old_string, new_string: input.new_string, replace_all: input.replace_all === true }];
  }
  return [];
}

/**
 * Make the changes one after another, each on what the ones before left.
 * All of them or none: the first that does not fit stops the call, and the
 * file is not written.
 */
export function applyEdits(text: string, path: string, edits: OneEdit[]): { text: string; count: number; at: number; inserted: string } {
  let current = text;
  let total = 0;
  let last = { at: 0, inserted: "" };
  edits.forEach((edit, i) => {
    const which = edits.length > 1 ? `edit ${i + 1} of ${edits.length}: ` : "";
    const none = edits.length > 1 ? " None of the edits were made." : "";
    if (edit.old_string === edit.new_string) {
      throw new ToolError(`${which}old_string and new_string are identical — nothing to do.${none}`);
    }
    const { text: updated, count, at, inserted } = replacePassage(current, edit.old_string, edit.new_string, edit.replace_all === true);
    if (count === 0) {
      if (edit.old_string === "") {
        throw new ToolError(`${which}old_string is empty.${none}`, "Name the text to replace, or use write for a whole file.");
      }
      const near = closest(current, edit.old_string);
      throw new ToolError(
        `${which}old_string not found in ${path}.${none}`,
        !near
          ? i > 0
            ? "Nothing in the file is close to it. An earlier edit in this call may have changed that passage."
            : "Nothing in the file is close to it. Read the file again."
          : near.exceptSpaces
            ? `It differs only in spaces or tabs. The file has:\n${near.shown}`
            : `The closest lines in the file are:\n${near.shown}`,
      );
    }
    if (count > 1 && !edit.replace_all) {
      throw new ToolError(
        `${which}old_string appears ${count} times in ${path}.${none}`,
        "Include more surrounding context to make it unique, or set replace_all.",
      );
    }
    current = updated;
    total += edit.replace_all ? count : 1;
    last = { at, inserted };
  });
  return { text: current, count: total, ...last };
}

const one = {
  old_string: z.string().describe("Exact text to replace, including indentation"),
  new_string: z.string().describe("Text to put in its place"),
  replace_all: z.boolean().optional().describe("Replace every occurrence"),
};

export const editTool = defineTool({
  name: "edit",
  description:
    "Replace an exact string in a file. The old_string must appear exactly once " +
    "unless replace_all is set. Read the file first, and leave out the line numbers read shows. " +
    "For several changes to one file, pass them as edits: they are made in order, each on the result of the one before, and all or none.",
  mutates: true,
  schema: z.object({
    path: z.string(),
    old_string: one.old_string.optional(),
    new_string: one.new_string.optional(),
    replace_all: one.replace_all,
    edits: z.array(z.object(one)).max(50).optional().describe("Several changes to this file, in place of old_string and new_string"),
  }),
  async execute(input, ctx) {
    const { path } = input;
    const abs = resolvePath(ctx.cwd, path);
    const edits = editsOf(input);
    if (edits.length === 0) {
      throw new ToolError("Nothing to change", "Pass old_string and new_string, or a list of them as edits.");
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

    const { text: updated, count, at, inserted } = applyEdits(text, path, edits);

    await ctx.changes?.record(abs, updated);
    await writeFile(abs, updated, "utf8");
    ctx.seen?.set(abs, fingerprint(updated));
    if (edits.length > 1) return `Made ${edits.length} edits to ${path} (${count} replacement${count === 1 ? "" : "s"}). The last one now reads:\n${around(updated, at, inserted)}`;
    return edits[0]!.replace_all ? `Replaced ${count} occurrence(s) in ${path}.` : `Edited ${path}. It now reads:\n${around(updated, at, inserted)}`;
  },
});

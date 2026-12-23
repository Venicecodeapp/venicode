import { z } from "zod";
import { defineTool } from "./types.js";

const MARK = { pending: "[ ]", in_progress: "[>]", done: "[x]" } as const;

/**
 * The steps of a longer task. The tool does nothing but hand the list back:
 * its use is that the model writes down what is left, sees it again, and the
 * user can follow along.
 */
export const todoTool = defineTool({
  name: "todo",
  description:
    "Keep the list of steps for a task that has three or more. Send the whole list every time. " +
    "Mark a step done as soon as it is, and keep exactly one in_progress while you work. Not for short tasks.",
  mutates: false,
  schema: z.object({
    items: z
      .array(z.object({ text: z.string().min(1), status: z.enum(["pending", "in_progress", "done"]) }))
      .min(1)
      .max(40),
  }),
  async execute({ items }) {
    return items.map((item) => `${MARK[item.status]} ${item.text}`).join("\n");
  },
});

/** What the tool line says: how far the list is. */
export function progress(input: unknown): string {
  const items = (input as { items?: Array<{ status?: string }> })?.items ?? [];
  return `${items.filter((item) => item.status === "done").length} of ${items.length} done`;
}

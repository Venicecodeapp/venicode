import { z } from "zod";
import { defineTool, ToolError } from "./types.js";

/**
 * Send a helper to look something up in the code.
 *
 * Its use is what stays out: thirty files read to answer one question fill
 * the window of the agent that has to write the change. The helper reads
 * them in a conversation of its own, and only its answer comes back.
 */
export const exploreTool = defineTool({
  name: "explore",
  description:
    "Send a helper to answer a question about the code, for example how a feature works or where something is used. " +
    "It can search and read, not change or run anything. Use it when the answer lies across many files; " +
    "for one or two files, read them yourself. Ask for several at once if the questions do not depend on each other. " +
    "It knows nothing of this conversation, so put everything it needs into the task. You get back only its answer.",
  mutates: false,
  schema: z.object({
    task: z.string().min(1).describe("The question, with all the context the helper needs"),
  }),
  execute({ task }, ctx) {
    if (!ctx.explore) throw new ToolError("There is no helper to send here");
    return ctx.explore(task);
  },
});

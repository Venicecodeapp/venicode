import { z } from "zod";
import { defineTool } from "./types.js";
import { describeState, findBackground, listBackground, newOutput, stopOne } from "./background.js";

export const processTool = defineTool({
  name: "process",
  description:
    "Look after commands started with bash and background: true. " +
    "output returns what one has printed since you last asked and whether it still runs; " +
    "stop ends one; list names them all. Stop what you started once you no longer need it.",
  mutates: false,
  schema: z.object({
    action: z.enum(["output", "stop", "list"]),
    id: z.string().optional().describe("The id bash gave when it started the command"),
    wait: z.number().int().min(0).max(30_000).optional().describe("With output: milliseconds to wait for more first"),
  }),
  async execute({ action, id, wait }, ctx) {
    if (action === "list" || !id) {
      const jobs = listBackground(ctx.cwd);
      if (jobs.length === 0) return "No command has been started in the background.";
      return jobs.map((job) => `${job.id}  ${describeState(job)}  ${job.command}`).join("\n");
    }
    const job = findBackground(id, ctx.cwd);
    if (action === "stop") {
      const was = job.exit !== null;
      await stopOne(job);
      const rest = newOutput(job).trim();
      return `${was ? `${id} had already ended` : `Stopped ${id}`} (${job.command}).${rest ? `\nIts last output:\n${rest}` : ""}`;
    }
    if (wait && !job.exit) {
      await new Promise<void>((done) => {
        const timer = setTimeout(finish, wait);
        function finish(): void {
          clearTimeout(timer);
          job.child.off("close", finish);
          ctx.signal?.removeEventListener("abort", finish);
          done();
        }
        job.child.once("close", finish);
        ctx.signal?.addEventListener("abort", finish, { once: true });
      });
    }
    const fresh = newOutput(job).trim();
    return `${id} ${describeState(job)}.\n${fresh || "(nothing new)"}`;
  },
});

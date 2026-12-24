import { spawn } from "node:child_process";
import { z } from "zod";
import { defineTool, ToolError } from "./types.js";
import { scrubEnv } from "./env.js";
import { currentShell, killTree } from "./shell.js";
import { OutputWindow } from "./output.js";
import { describeState, newOutput, startBackground } from "./background.js";
import { resolve as resolvePathName } from "node:path";
import { SecretDiffFilter } from "../gitlook.js";

const DEFAULT_TIMEOUT = 120_000;
const MAX_TIMEOUT = 600_000;

export const bashTool = defineTool({
  name: "bash",
  description:
    "Run a shell command in the working directory. Returns combined stdout and stderr. " +
    "Use for builds, tests and git. Every command starts in the working directory: a cd does not carry over " +
    "to the next one. Nobody can answer a prompt, so pass flags such as --yes. " +
    "The system prompt says which shell it is. " +
    "For something that keeps running, such as a development server or a watcher, set background: true: " +
    "it returns at once with an id, and the process tool reads its output and stops it.",
  mutates: true,
  schema: z.object({
    command: z.string().describe("The shell command to run"),
    timeout: z.number().int().min(1000).max(MAX_TIMEOUT).optional().describe("Milliseconds"),
    background: z.boolean().optional().describe("Start it and return at once, for a server or a watcher"),
  }),
  async execute({ command, timeout, background }, ctx) {
    if (background) {
      if (ctx.signal?.aborted) throw new ToolError("Interrupted before it started");
      const job = startBackground(command, ctx);
      // A moment, so a command that fails at once says so here and not a turn later.
      await new Promise((done) => setTimeout(done, 400));
      const first = newOutput(job).trim();
      return (
        `Started in the background as ${job.id}: ${describeState(job)}.` +
        (first ? `
So far it printed:
${first}` : "") +
        (job.exit ? "" : `
Read more with process (action "output", id "${job.id}"), and stop it with action "stop" when you are done.`)
      );
    }
    return new Promise<string>((resolve, reject) => {
      if (ctx.signal?.aborted) {
        reject(new ToolError("Interrupted before it started"));
        return;
      }
      const shell = currentShell();
      const child = spawn(shell.file, shell.args(command), {
        cwd: ctx.cwd,
        windowsHide: true,
        // Its own process group, so a timeout or Ctrl-C ends what it started
        // too (`npm test` → node → workers), not only the shell.
        detached: process.platform !== "win32",
        env: {
          ...scrubEnv(process.env),
          // Keep the agent out of interactive pagers and colour codes.
          GIT_PAGER: "cat",
          PAGER: "cat",
          NO_COLOR: "1",
          TERM: "dumb",
        },
      });

      const out = new OutputWindow();
      const isSecretName = (name: string): boolean => ctx.isSecret?.(resolvePathName(ctx.cwd, name)) ?? false;
      const filters = [child.stdout, child.stderr].map((stream) => {
        const filter = new SecretDiffFilter(isSecretName);
        // Decoded by the stream, so a character split across two chunks survives.
        stream.setEncoding("utf8").on("data", (text: string) => out.push(filter.push(text)));
        return filter;
      });
      /** The last line of each stream, if it ended without a line break. */
      const settle = (): void => filters.forEach((filter) => out.push(filter.end()));

      const limit = Math.min(timeout ?? DEFAULT_TIMEOUT, MAX_TIMEOUT);
      const timer = setTimeout(() => {
        killTree(child);
        settle();
        resolve(`${out}\n\n[timed out after ${limit}ms]`);
      }, limit);

      const onAbort = () => {
        killTree(child);
        clearTimeout(timer);
        reject(new ToolError("Interrupted"));
      };
      ctx.signal?.addEventListener("abort", onAbort, { once: true });

      child.on("error", (err) => {
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
        reject(new ToolError(`Failed to run command: ${err.message}`));
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
        settle();
        const body = out.toString().trim() || "(no output)";
        // Non-zero exit is information for the model, not a failure of the tool.
        resolve(code === 0 ? body : `${body}\n\n[exit code ${code}]`);
      });
    });
  },
});

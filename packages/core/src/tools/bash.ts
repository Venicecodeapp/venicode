import { spawn } from "node:child_process";
import { z } from "zod";
import { defineTool, ToolError } from "./types.js";
import { scrubEnv } from "./env.js";
import { currentShell, killTree } from "./shell.js";
import { OutputWindow } from "./output.js";

const DEFAULT_TIMEOUT = 120_000;
const MAX_TIMEOUT = 600_000;

export const bashTool = defineTool({
  name: "bash",
  description:
    "Run a shell command in the working directory. Returns combined stdout and stderr. " +
    "Use for builds, tests and git. Every command starts in the working directory: a cd does not carry over " +
    "to the next one. Nobody can answer a prompt, so pass flags such as --yes. " +
    "The system prompt says which shell it is.",
  mutates: true,
  schema: z.object({
    command: z.string().describe("The shell command to run"),
    timeout: z.number().int().min(1000).max(MAX_TIMEOUT).optional().describe("Milliseconds"),
  }),
  execute({ command, timeout }, ctx) {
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
      for (const stream of [child.stdout, child.stderr]) {
        // Decoded by the stream, so a character split across two chunks survives.
        stream.setEncoding("utf8").on("data", (text: string) => out.push(text));
      }

      const limit = Math.min(timeout ?? DEFAULT_TIMEOUT, MAX_TIMEOUT);
      const timer = setTimeout(() => {
        killTree(child);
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
        const body = out.toString().trim() || "(no output)";
        // Non-zero exit is information for the model, not a failure of the tool.
        resolve(code === 0 ? body : `${body}\n\n[exit code ${code}]`);
      });
    });
  },
});

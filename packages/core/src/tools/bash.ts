import { spawn } from "node:child_process";
import { z } from "zod";
import { defineTool, ToolError } from "./types.js";
import { scrubEnv } from "./env.js";

const DEFAULT_TIMEOUT = 120_000;
const MAX_TIMEOUT = 600_000;
const MAX_OUTPUT = 30_000;

export const bashTool = defineTool({
  name: "bash",
  description:
    "Run a shell command in the working directory. Returns combined stdout and stderr. " +
    "Use for builds, tests, git and file inspection.",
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
      const child = spawn("bash", ["-c", command], {
        cwd: ctx.cwd,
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

      let out = "";
      let truncated = false;
      const append = (buf: Buffer) => {
        if (truncated) return;
        out += buf.toString("utf8");
        if (out.length > MAX_OUTPUT) {
          out = `${out.slice(0, MAX_OUTPUT)}\n… [output truncated at ${MAX_OUTPUT} characters]`;
          truncated = true;
        }
      };
      child.stdout.on("data", append);
      child.stderr.on("data", append);

      const limit = Math.min(timeout ?? DEFAULT_TIMEOUT, MAX_TIMEOUT);
      const killTree = () => {
        try {
          if (child.pid !== undefined && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      };
      const timer = setTimeout(() => {
        killTree();
        resolve(`${out}\n\n[timed out after ${limit}ms]`);
      }, limit);

      const onAbort = () => {
        killTree();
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
        const body = out.trim() === "" ? "(no output)" : out.trim();
        // Non-zero exit is information for the model, not a failure of the tool.
        resolve(code === 0 ? body : `${body}\n\n[exit code ${code}]`);
      });
    });
  },
});

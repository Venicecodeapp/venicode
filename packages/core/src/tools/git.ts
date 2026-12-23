import { spawn } from "node:child_process";

/**
 * Ask git something, on venicode's own account and without the user's yes.
 *
 * So it must not start anything else: core.fsmonitor in a repository's own
 * settings names a program that git would run to answer the question.
 */
export function git(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "core.fsmonitor=false", ...args], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks).toString("utf8")) : reject(new Error("git failed"))));
  });
}

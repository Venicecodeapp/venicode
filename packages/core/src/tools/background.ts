import { spawn, type ChildProcess } from "node:child_process";
import { resolve as resolvePathName } from "node:path";
import { scrubEnv } from "./env.js";
import { currentShell, killTree } from "./shell.js";
import { OutputWindow } from "./output.js";
import { SecretDiffFilter } from "../gitlook.js";
import { ToolError, type ToolContext } from "./types.js";

/**
 * Commands that keep running while the agent goes on: a development server,
 * a watcher. They belong to the project folder they were started in, and to
 * this process: when it exits, so do they.
 */
export interface Background {
  id: string;
  cwd: string;
  command: string;
  startedAt: number;
  /** Null while it runs. */
  exit: { code: number | null; at: number } | null;
  child: ChildProcess;
  /** How much of the output has been handed over already. */
  read: number;
  text: string;
}

const MAX_RUNNING = 6;
/** What is kept of one command's output, the newest part. */
const KEPT = 200_000;

const running = new Map<string, Background>();
let serial = 0;

process.once("exit", () => {
  for (const job of running.values()) if (!job.exit) killTree(job.child);
});

export function startBackground(command: string, ctx: ToolContext): Background {
  const mine = [...running.values()].filter((job) => job.cwd === ctx.cwd && !job.exit);
  if (mine.length >= MAX_RUNNING) {
    throw new ToolError(`${MAX_RUNNING} commands are already running in the background`, "Stop one with the process tool first.");
  }
  const shell = currentShell();
  const child = spawn(shell.file, shell.args(command), {
    cwd: ctx.cwd,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...scrubEnv(process.env), GIT_PAGER: "cat", PAGER: "cat", NO_COLOR: "1", TERM: "dumb" },
  });
  const job: Background = {
    id: `bg${++serial}`,
    cwd: ctx.cwd,
    command,
    startedAt: Date.now(),
    exit: null,
    child,
    read: 0,
    text: "",
  };
  const isSecretName = (name: string): boolean => ctx.isSecret?.(resolvePathName(ctx.cwd, name)) ?? false;
  const take = (text: string): void => {
    job.text += text;
    if (job.text.length > KEPT * 2) {
      const cut = job.text.length - KEPT;
      job.text = job.text.slice(cut);
      job.read = Math.max(0, job.read - cut);
    }
  };
  for (const stream of [child.stdout!, child.stderr!]) {
    const filter = new SecretDiffFilter(isSecretName);
    stream.setEncoding("utf8").on("data", (text: string) => take(filter.push(text)));
    stream.on("end", () => take(filter.end()));
  }
  child.on("error", (err) => {
    take(`\nFailed to run command: ${err.message}\n`);
    job.exit ??= { code: null, at: Date.now() };
  });
  child.on("close", (code) => {
    job.exit ??= { code, at: Date.now() };
  });
  running.set(job.id, job);
  return job;
}

export function findBackground(id: string, cwd: string): Background {
  const job = running.get(id);
  if (!job || job.cwd !== cwd) {
    const known = listBackground(cwd).map((j) => j.id);
    throw new ToolError(`No background command ${id}`, known.length > 0 ? `There ${known.length === 1 ? "is" : "are"}: ${known.join(", ")}.` : "None has been started in this session.");
  }
  return job;
}

export function listBackground(cwd: string): Background[] {
  return [...running.values()].filter((job) => job.cwd === cwd);
}

/** What it printed since it was last asked, newest last, cut to a size a model can take. */
export function newOutput(job: Background): string {
  const fresh = job.text.slice(job.read);
  job.read = job.text.length;
  const window = new OutputWindow(4_000, 12_000);
  window.push(fresh);
  return window.toString();
}

export function describeState(job: Background): string {
  const seconds = Math.round(((job.exit?.at ?? Date.now()) - job.startedAt) / 1000);
  if (!job.exit) return `running for ${seconds}s`;
  return job.exit.code === 0 ? `ended after ${seconds}s` : `ended after ${seconds}s with exit code ${job.exit.code ?? "unknown"}`;
}

/** Stop one, and wait until it is gone or a moment has passed. */
export async function stopOne(job: Background): Promise<void> {
  if (job.exit) return;
  killTree(job.child);
  await new Promise<void>((done) => {
    const timer = setTimeout(done, 3_000);
    job.child.once("close", () => {
      clearTimeout(timer);
      done();
    });
  });
  job.exit ??= { code: null, at: Date.now() };
}

/** Something is still running. */
export function anyInBackground(): boolean {
  return [...running.values()].some((job) => !job.exit);
}

/**
 * Stop what was started in the background: everything, or what belongs to
 * one project folder. For the program around the agent, when a session ends.
 */
export async function stopBackground(cwd?: string): Promise<number> {
  const mine = [...running.values()].filter((job) => (cwd === undefined || job.cwd === cwd) && !job.exit);
  await Promise.all(mine.map(stopOne));
  for (const job of [...running.values()]) if (cwd === undefined || job.cwd === cwd) running.delete(job.id);
  return mine.length;
}

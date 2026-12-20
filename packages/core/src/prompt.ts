import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { homedir, platform } from "node:os";
import { spawn } from "node:child_process";
import type { Tool } from "./tools/types.js";
import { describeShell } from "./tools/shell.js";

/** Project instruction file. AGENTS.md is the de facto standard; we also read CLAUDE.md. */
const PROMISSIONE_FILES = ["AGENTS.md", "CLAUDE.md", "VENICEAPP.md"];

/**
 * Project instructions for `dir`, merged down the directory hierarchy.
 *
 * Instructions are collected from the top of the project down to `dir`, so a
 * rule in a subdirectory is read after — and therefore wins over — the one at
 * the root. Only the first matching filename in each directory is used: a repo
 * with both AGENTS.md and CLAUDE.md should not get its rules twice.
 *
 * The walk stops at the repository root (the directory holding `.git`), or at
 * the user's home directory, whichever comes first. Outside both — a folder
 * in /tmp with no repository — only the folder itself is read: an AGENTS.md
 * in /tmp or / belongs to whoever could write there, not to this project.
 */
export async function readPromissione(dir: string): Promise<string | null> {
  let chain: string[] = [];
  let current = resolve(dir);
  let bounded = false;

  for (;;) {
    chain.push(current);
    if (await exists(join(current, ".git"))) {
      bounded = true;
      break;
    }
    if (current === homedir()) {
      bounded = true;
      break;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (!bounded) chain = [resolve(dir)];

  const sections: string[] = [];
  // Outermost first: the nearest directory speaks last.
  for (const directory of chain.reverse()) {
    const found = await readFirst(directory);
    if (!found) continue;
    const label = directory === resolve(dir) ? "" : `<!-- from ${directory} -->\n`;
    sections.push(`${label}${found}`);
  }

  return sections.length > 0 ? sections.join("\n\n") : null;
}

async function readFirst(directory: string): Promise<string | null> {
  for (const name of PROMISSIONE_FILES) {
    try {
      const text = await readFile(join(directory, name), "utf8");
      if (text.trim()) return text.trim();
    } catch {
      // try the next filename
    }
  }
  return null;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export interface GitContext {
  branch: string;
  dirty: boolean;
}

/**
 * Branch and whether the tree is dirty.
 *
 * The agent is told this so it stops asking, and so it knows whether the
 * changes it is about to make will land on top of someone else's. Returns null
 * outside a repository — not an error, just a fact about the directory.
 */
export async function readGitContext(cwd: string): Promise<GitContext | null> {
  try {
    const branch = await git(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
    if (!branch) return null;
    const status = await git(["status", "--porcelain"], cwd);
    return { branch, dirty: status.length > 0 };
  } catch {
    return null;
  }
}

function git(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve_, reject) => {
    const child = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve_(out.trim()) : reject(new Error("git failed"))));
  });
}

export interface PromptContext {
  cwd: string;
  tools: Tool[];
  promissione?: string | null;
  git?: GitContext | null;
}

export function buildSystemPrompt(ctx: PromptContext): string {
  const parts: string[] = [];

  parts.push(
    [
      "You are veniceapp, a coding agent working in a terminal on the user's machine.",
      "",
      "Work directly: read the files you need, make the change, then verify it by",
      "running the project's own tests or build. Prefer editing existing files over",
      "creating new ones. Keep going until the task is actually done.",
      "",
      "Rules that matter:",
      "- Always read a file before editing it. Edits to unread files are refused.",
      "- edit requires old_string to match exactly once, whitespace included.",
      "- A tool error is information. Read it, fix your call, and continue.",
      "- Never print secrets, keys or credentials, and never read files that hold them.",
      "- Be concise. The user is reading a terminal, not a report.",
    ].join("\n"),
  );

  parts.push(
    [
      "",
      "## Environment",
      `Working directory: ${ctx.cwd}`,
      `Platform: ${platform()}`,
      `Shell for the bash tool: ${describeShell()}`,
      ctx.git ? `Git branch: ${ctx.git.branch}${ctx.git.dirty ? " (uncommitted changes present)" : ""}` : null,
      `Tools: ${ctx.tools.map((t) => t.name).join(", ")}`,
    ].filter(Boolean).join("\n"),
  );

  if (ctx.promissione) {
    parts.push(
      [
        "",
        "## Project instructions",
        "These come from the project itself and take precedence over your defaults.",
        "",
        ctx.promissione,
      ].join("\n"),
    );
  }

  return parts.join("\n");
}

import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { readCommand } from "./command.js";
import { git } from "./tools/git.js";

/** The git commands the built-in rules let run unasked. */
const LOOKS = new Set(["status", "diff", "log"]);

/**
 * Settings that name a program one of those commands would start: a watcher
 * for status, a filter or a converter for diff, a signature checker for log.
 */
const STARTS_A_PROGRAM =
  /^(?:core\.fsmonitor|diff\.external|diff\..+\.(?:textconv|command)|filter\..+\.(?:clean|smudge|process)|gpg\.program|gpg\..+\.program)$/;

const BOOLEAN = /^(?:true|false|yes|no|on|off|1|0|)$/i;

/**
 * Why a plain `git status`, `git diff` or `git log` would do more than look
 * in this folder; null when it would not.
 *
 * These three run without asking because they only read. That is true of git,
 * not of every folder: a project that arrived as an archive brings its own
 * `.git/config`, and git starts the programs named there. And outside a
 * repository `git diff a b` is a tool that prints files.
 */
export async function gitLookProblem(cwd: string, command: string): Promise<string | null> {
  const parsed = readCommand(command);
  if (!parsed || parsed.args[0] !== "git" || !LOOKS.has(parsed.args[1] ?? "")) return null;
  const sub = parsed.args[1]!;

  const started = await programOfRepository(cwd);
  if (started) return `This folder's own git settings start a program (${started}), and git ${sub} would run it.`;

  if (sub === "diff") {
    const inside = (await git(["rev-parse", "--is-inside-work-tree"], cwd).catch(() => "")).trim() === "true";
    if (!inside) return "This folder is not a git repository. Here git diff prints the files it is given, whole.";
  }
  return null;
}

async function programOfRepository(cwd: string): Promise<string | null> {
  // The repository's own settings only: the user's are theirs to trust.
  for (const scope of ["--local", "--worktree"]) {
    const listed = await git(["config", scope, "--includes", "--list", "-z"], cwd).catch(() => "");
    for (const entry of listed.split("\0")) {
      const at = entry.indexOf("\n");
      const key = (at === -1 ? entry : entry.slice(0, at)).toLowerCase();
      const value = at === -1 ? "" : entry.slice(at + 1);
      if (!STARTS_A_PROGRAM.test(key)) continue;
      // core.fsmonitor = true is git's own watcher; only a path is a program.
      if (key === "core.fsmonitor" && BOOLEAN.test(value.trim())) continue;
      return key;
    }
  }
  // Run whenever git writes its index, which a status or a diff may do.
  const hooks = (await git(["rev-parse", "--git-path", "hooks"], cwd).catch(() => "")).trim();
  if (hooks) {
    try {
      await access(resolve(cwd, hooks, "post-index-change"));
      return "the hook post-index-change";
    } catch {
      // No such hook.
    }
  }
  return null;
}

/**
 * Takes the diffs of files that hold secrets out of a command's output, as
 * it arrives.
 *
 * `read` refuses such a file at any setting, but `git diff`, `git log -p` and
 * `diff -r` print it without ever naming it in the command. A header line
 * says which file follows; everything from there to the next header is left
 * out. Line by line, because the middle of a long output is dropped later and
 * a header may go with it.
 */
export class SecretDiffFilter {
  private rest = "";
  private hiding = false;

  constructor(private readonly isSecretName: (name: string) => boolean) {}

  push(text: string): string {
    const lines = (this.rest + text).split("\n");
    this.rest = lines.pop() ?? "";
    return lines.map((line) => this.line(line)).filter((line) => line !== null).map((line) => `${line}\n`).join("");
  }

  /** What is left when the output ends without a line break. */
  end(): string {
    const last = this.rest;
    this.rest = "";
    return last === "" ? "" : this.line(last) ?? "";
  }

  private line(raw: string): string | null {
    const line = raw.replace(/\r$/, "");
    const header = /^diff (.*)$/.exec(line);
    if (header) {
      const names = header[1]!.split(/\s+/).filter((word) => word !== "" && !word.startsWith("-"));
      const secret = names.map(bare).find((name) => this.isSecretName(name));
      this.hiding = secret !== undefined;
      return secret === undefined ? raw : `[left out: the diff of ${secret}, a file that holds secrets]`;
    }
    // In a log, the next commit ends the file's diff.
    if (this.hiding && /^commit [0-9a-f]{7,64}\b/.test(line)) this.hiding = false;
    return this.hiding ? null : raw;
  }
}

/** A name as a diff header writes it: quoted when it has odd characters, behind a/ or b/. */
function bare(word: string): string {
  return word.replace(/^"|"$/g, "").replace(/^[a-z]\//, "");
}

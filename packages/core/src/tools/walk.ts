import { lstat, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { APP_DIR, LEGACY_APP_DIR } from "../appdir.js";
import { git } from "./git.js";
import { ToolError } from "./types.js";

/** Directories never worth walking into, and never worth sending to a model. */
export const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", ".next", ".turbo",
  "coverage", ".venv", "venv", "__pycache__", ".cache", "target", "vendor",
  ".pnpm-store", ".DS_Store",
]);

export interface WalkEntry {
  abs: string;
  rel: string;
  mtimeMs: number;
  size: number;
}

/**
 * The files a search covers: those under a folder, or the one file named.
 * A path that is not there is an error. "No matches" would be a wrong answer,
 * and the model would go on believing it.
 */
export async function filesAt(root: string, shown: string): Promise<FilesFound> {
  const info = await stat(root).catch(() => null);
  if (!info) throw new ToolError(`Path not found: ${shown}`, "Leave path out to search the whole project.");
  if (info.isDirectory()) return { ...(await filesIn(root)), single: false };
  return { entries: [{ abs: root, rel: basename(root), mtimeMs: info.mtimeMs, size: info.size }], ignoring: false, single: true };
}

export interface FilesFound {
  entries: WalkEntry[];
  /** The path was a file, not a folder. */
  single: boolean;
  /** Files that .gitignore leaves out are not among them. */
  ignoring: boolean;
}

/** To go with "nothing found", so that nobody takes it for more than it says. */
export const IGNORING = "Files that .gitignore leaves out were not searched. Name their folder in path to search it.";

const CAP = 20_000;

/**
 * In a git repository, the files git knows or would add: generated code and
 * logs bury what is being looked for. An ignored folder that is searched by
 * name has no such files, and is walked like any other.
 */
async function filesIn(root: string, depth = 0): Promise<{ entries: WalkEntry[]; ignoring: boolean }> {
  const listed = await git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], root).catch(() => "");
  const names = [...new Set(listed.split("\0"))]
    .filter((rel) => rel !== "" && rel !== "./" && !rel.split("/").some((name, i, all) => skipped(name, all[i - 1])))
    .slice(0, CAP);
  if (names.length === 0) return { entries: await walk(root), ignoring: false };

  const found = await Promise.all(
    names.map(async (name): Promise<WalkEntry[]> => {
      const rel = name.replace(/\/$/, "");
      const abs = join(root, rel);
      const info = await lstat(abs).catch(() => null); // deleted, but still in git
      if (info?.isFile()) return [{ abs, rel, mtimeMs: 0, size: 0 }];
      // A repository inside this one is listed as a folder, without its files.
      if (!info?.isDirectory() || depth >= 3) return [];
      const inner = await filesIn(abs, depth + 1);
      return inner.entries.map((entry) => ({ ...entry, rel: `${rel}/${entry.rel}` }));
    }),
  );
  return { entries: found.flat().slice(0, CAP), ignoring: true };
}

function skipped(name: string, parent: string | undefined): boolean {
  // venicode's own transcripts: a search would find the conversation about
  // the code instead of the code, and send old sessions to the model.
  return SKIP_DIRS.has(name) || (name === "ridotto" && parent !== undefined && [APP_DIR, LEGACY_APP_DIR].includes(parent));
}

/** Depth-first file walk with sane excludes and a hard cap. */
export async function walk(root: string, cap = CAP): Promise<WalkEntry[]> {
  const found: WalkEntry[] = [];
  const stack: Array<{ dir: string; prefix: string }> = [{ dir: root, prefix: "" }];

  while (stack.length > 0 && found.length < cap) {
    const { dir, prefix } = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue; // unreadable directory: skip rather than fail the whole walk
    }
    for (const e of entries) {
      if (skipped(e.name, basename(dir))) continue;
      const abs = join(dir, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        stack.push({ dir: abs, prefix: rel });
      } else if (e.isFile()) {
        found.push({ abs, rel, mtimeMs: 0, size: 0 });
        if (found.length >= cap) break;
      }
    }
  }
  return found;
}

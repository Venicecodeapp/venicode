import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { APP_DIR, LEGACY_APP_DIR } from "../appdir.js";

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

/** Depth-first file walk with sane excludes and a hard cap. */
export async function walk(root: string, cap = 20_000): Promise<WalkEntry[]> {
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
      if (e.name.startsWith(".") && SKIP_DIRS.has(e.name)) continue;
      if (SKIP_DIRS.has(e.name)) continue;
      // venicode's own transcripts: a search would find the conversation about
      // the code instead of the code, and send old sessions to the model.
      if (e.name === "ridotto" && [APP_DIR, LEGACY_APP_DIR].includes(basename(dir))) continue;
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

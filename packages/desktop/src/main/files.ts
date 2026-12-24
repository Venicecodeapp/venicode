import { readdir } from "node:fs/promises";
import { join } from "node:path";

/** Folders that hold nothing a message would point at: other people's code, and our own and git's records. */
const SKIPPED = new Set(["node_modules", ".git", ".venicode"]);

/** A project can be any size. The list stops here, and says that it did. */
export const MOST_FILES = 5000;
export const MOST_MATCHES = 50;
/** Folders looked into at most, so a tree of empty folders ends too. */
const MOST_FOLDERS = 20_000;

export interface FileList {
  /** Paths from the project folder down, with forward slashes on every system. */
  files: string[];
  /** The project has more files than were listed. */
  capped: boolean;
}

/**
 * The project's files, for the names offered after an `@`. Only names: no
 * file is opened. Level by level, so that when the list is cut it holds the
 * files near the top and not all of one deep folder. Links are passed by: one
 * that points out of the project would list what is not in it. `denied`
 * is asked about every path, with forward slashes, as the charter reads them.
 */
export async function listFiles(cwd: string, denied: (path: string) => boolean, most = MOST_FILES): Promise<FileList> {
  const files: string[] = [];
  const folders: string[] = [""];
  let looked = 0;
  for (let next = folders.shift(); next !== undefined; next = folders.shift()) {
    if (++looked > MOST_FOLDERS) return { files, capped: true };
    let entries;
    try {
      entries = await readdir(next ? join(cwd, ...next.split("/")) : cwd, { withFileTypes: true });
    } catch {
      // A folder that cannot be read has nothing to offer.
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isSymbolicLink() || SKIPPED.has(entry.name)) continue;
      const path = next ? `${next}/${entry.name}` : entry.name;
      if (denied(path)) continue;
      if (entry.isDirectory()) folders.push(path);
      else if (entry.isFile()) {
        if (files.length >= most) return { files, capped: true };
        files.push(path);
      }
    }
  }
  return { files, capped: false };
}

/**
 * The files that fit what was typed after the `@`, best first: a name that
 * starts with it, then a name that holds it, then a path that holds it. Among
 * equals the shorter path comes first. Capitals do not matter.
 */
export function matchFiles(files: readonly string[], typed: string, most = MOST_MATCHES): string[] {
  const query = typed.toLowerCase();
  const ranked: { path: string; rank: number }[] = [];
  for (const path of files) {
    const lower = path.toLowerCase();
    const name = lower.slice(lower.lastIndexOf("/") + 1);
    const rank = query === "" || name.startsWith(query) ? 0 : name.includes(query) ? 1 : lower.includes(query) ? 2 : -1;
    if (rank !== -1) ranked.push({ path, rank });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return ranked.slice(0, most).map(({ path }) => path);
}

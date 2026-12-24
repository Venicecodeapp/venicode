import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { APP_DIR, git } from "@venicode/core";

/**
 * The project's files by name, for finishing a path typed after `@`.
 *
 * Only names are read here, never a file: a message with `@src/app.ts` goes
 * to the model as it was typed, and the model reads the file with its own
 * tool, through the charter like any other read.
 */
const MOST_FILES = 20_000;
/** How deep the walk goes where there is no git to ask. */
const DEEPEST = 12;

/** Folders whose files are nobody's to mention, whoever lists them. */
function passedBy(parts: string[]): boolean {
  return parts.some((name, i) => name === "node_modules" || name === ".git" || (name === "ridotto" && parts[i - 1] === APP_DIR));
}

/**
 * Paths from the project's folder, with `/` between their parts on every
 * system. In a git repository these are the files git knows or would add, so
 * what .gitignore leaves out is left out here as well. Elsewhere the folder
 * is walked, past node_modules and every folder whose name begins with a dot.
 *
 * `denied` is asked about each one, and a path it refuses is not in the list:
 * a name that is never to be read is not offered either.
 */
export async function projectFiles(cwd: string, denied: (path: string) => boolean): Promise<string[]> {
  const listed = await git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], cwd).catch(() => "");
  const names = listed === "" ? await walk(cwd) : [...new Set(listed.split("\0"))].filter((name) => name !== "" && !name.endsWith("/"));
  return names
    .filter((name) => !passedBy(name.split("/")) && !denied(name))
    .slice(0, MOST_FILES)
    .sort();
}

async function walk(root: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (folder: string, rel: string, depth: number): Promise<void> => {
    if (found.length >= MOST_FILES || depth > DEEPEST) return;
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const name = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        // A link to a folder is not followed: it may lead out of the project, or back into it.
        if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
        await visit(join(folder, entry.name), name, depth + 1);
      } else if (entry.isFile()) {
        found.push(name);
        if (found.length >= MOST_FILES) return;
      }
    }
  };
  await visit(root, "", 0);
  return found;
}

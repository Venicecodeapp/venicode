import { mkdir, readdir, rename, rmdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** The product's name, wherever a person reads it. */
export const APP_NAME = "veniceapp";

/** The folder the app keeps its state in — in the home folder and in each project. */
export const APP_DIR = ".veniceapp";

/** Where that state lived while the project was called bauta. */
export const LEGACY_APP_DIR = ".bauta";

/** ~/.veniceapp: the user's own charter, MCP approvals, update cache. */
export function userDir(home: string = homedir()): string {
  return join(home, APP_DIR);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Moves ~/.bauta to ~/.veniceapp the first time the renamed app runs, so the
 * user's own charter, their MCP approvals and the update cache carry over.
 * Does nothing when there is nothing to move or the new folder already
 * exists. Never throws: a move that fails only means starting fresh.
 */
export async function migrateUserDir(home: string = homedir()): Promise<boolean> {
  const from = join(home, LEGACY_APP_DIR);
  const to = join(home, APP_DIR);
  if (!(await exists(from)) || (await exists(to))) return false;
  try {
    await rename(from, to);
    return true;
  } catch {
    return false;
  }
}

/**
 * The path of a file in the project's own folder (`.veniceapp/<name>`). When
 * only the old `.bauta/<name>` exists, that one is used: a project's deny
 * rules and its MCP list must not quietly vanish because the app was renamed.
 * The project folder may be under version control, so it is read in place,
 * never moved.
 */
export async function projectFile(cwd: string, name: string): Promise<string> {
  const current = join(cwd, APP_DIR, name);
  if (await exists(current)) return current;
  const legacy = join(cwd, LEGACY_APP_DIR, name);
  return (await exists(legacy)) ? legacy : current;
}

/**
 * Sessions are the app's own record, not project files, so an old
 * `.bauta/ridotto` is moved to `.veniceapp/ridotto` once. The old `.bauta`
 * folder is removed only if that leaves it empty.
 */
export async function migrateProjectSessions(cwd: string): Promise<void> {
  const from = join(cwd, LEGACY_APP_DIR, "ridotto");
  const to = join(cwd, APP_DIR, "ridotto");
  if (!(await exists(from)) || (await exists(to))) return;
  try {
    await mkdir(join(cwd, APP_DIR), { recursive: true });
    await rename(from, to);
    if ((await readdir(join(cwd, LEGACY_APP_DIR))).length === 0) await rmdir(join(cwd, LEGACY_APP_DIR));
  } catch {
    // Leave both in place; the old sessions just will not be listed.
  }
}

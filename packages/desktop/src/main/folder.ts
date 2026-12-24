import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";

/**
 * Why a task cannot start in this folder, or null when it can.
 *
 * Asked before every task, not only when the folder is chosen: a folder
 * deleted while the app is open would otherwise be made again by the session
 * record, and the agent would work in an empty copy of it.
 */
export async function folderProblem(cwd: string): Promise<string | null> {
  try {
    if ((await stat(cwd)).isDirectory()) return null;
    return `${cwd} is not a folder. Choose the project folder again.`;
  } catch {
    return `The project folder ${cwd} is not there any more. Choose a folder again.`;
  }
}

/** The path with its links followed, or as it is when it cannot be read. */
async function real(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

/**
 * True for the home folder and for any folder that holds it. There the agent
 * reaches everything the user owns, which is allowed but worth saying.
 */
export async function holdsHome(cwd: string, home: string): Promise<boolean> {
  if (!cwd || !home) return false;
  const inside = relative(await real(cwd), await real(home));
  return inside === "" || (!inside.startsWith("..") && !isAbsolute(inside));
}

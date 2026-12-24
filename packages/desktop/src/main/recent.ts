import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

/** How many project folders the menu remembers. */
export const MOST_RECENT = 8;

/** A folder as the settings may hold it: one whole path, on one line. */
export function isFolderPath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && isAbsolute(value) && !/[\u0000-\u001f\u007f]/.test(value);
}

/**
 * The stored list, read as a list of folders. The file can be edited by
 * hand: what is not a path is left out, a path is listed once, and the list
 * never grows past what the menu shows.
 */
export function readRecent(stored: unknown): string[] {
  const folders = Array.isArray(stored) ? stored.filter(isFolderPath) : [];
  return [...new Set(folders)].slice(0, MOST_RECENT);
}

/** The list with `folder` at the top: it is the one in use now. */
export function withRecent(recent: readonly string[], folder: string): string[] {
  if (!isFolderPath(folder)) return [...recent];
  return [folder, ...recent.filter((other) => other !== folder)].slice(0, MOST_RECENT);
}

export function withoutRecent(recent: readonly string[], folder: unknown): string[] {
  return recent.filter((other) => other !== folder);
}

/** A remembered folder, and whether it is still there. */
export interface RecentFolder {
  path: string;
  gone: boolean;
}

/** Looked at each time the menu opens: a folder can be deleted, or come back with its disk. */
export async function recentFolders(recent: readonly string[]): Promise<RecentFolder[]> {
  return Promise.all(recent.map(async (path) => ({
    path,
    gone: !(await stat(path).then((found) => found.isDirectory(), () => false)),
  })));
}

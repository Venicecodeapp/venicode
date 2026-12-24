import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ToolError } from "./types.js";

/** Resolve a tool-supplied path against the session cwd. */
export function resolvePath(cwd: string, p: string): string {
  if (!p || typeof p !== "string") throw new ToolError("path is required");
  return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

/**
 * Path as the user would recognise it, for messages and charter matching.
 * Always with forward slashes: charter patterns are written that way, and on
 * Windows a backslashed src\.env must meet the same rules as src/.env.
 */
export function displayPath(cwd: string, abs: string): string {
  const rel = relative(cwd, abs);
  const shown = rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : abs;
  return toSlash(shown);
}

export function toSlash(p: string): string {
  return p.replace(/\\/g, "/");
}

/**
 * The path with every symlink resolved. A file that does not exist yet (a
 * write) is resolved through its nearest existing parent. Charter checks run
 * on this as well as on the name the model used: a committed symlink named
 * docs/notes.txt that points at ~/.ssh/id_ed25519 is the key, not a note.
 */
export function realPath(abs: string): string {
  try {
    return onDisk(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) return abs;
    return join(realPath(parent), basename(abs));
  }
}

/**
 * Resolved by the system itself, so the name comes back as the disk has it.
 * Node's own walk keeps the letters that were typed, and on macOS and Windows
 * more than one spelling opens a file: `server.\u212Aey` (a Kelvin sign) is
 * server.key, `.\u017Fsh` (a long s) is .ssh. A rule about names has to see
 * the name that was opened.
 */
function onDisk(abs: string): string {
  try {
    return realpathSync.native(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw err;
    // A drive the system call cannot name (some network and RAM disks on Windows).
    return realpathSync(abs);
  }
}

/**
 * A name as a filesystem that ignores case would take it: compatibility
 * forms and case folded away. For matching rules only, never for opening.
 */
export function foldName(path: string): string {
  return path.normalize("NFKC").toUpperCase().toLowerCase();
}

/** Is `abs` the project folder or somewhere inside it? Both sides real paths. */
export function isInside(root: string, abs: string): boolean {
  const rel = relative(root, abs);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

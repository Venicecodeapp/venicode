import { isAbsolute, relative, resolve } from "node:path";
import { ToolError } from "./types.js";

/** Resolve a tool-supplied path against the session cwd. */
export function resolvePath(cwd: string, p: string): string {
  if (!p || typeof p !== "string") throw new ToolError("path is required");
  return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

/** Path as the user would recognise it, for messages and charter matching. */
export function displayPath(cwd: string, abs: string): string {
  const rel = relative(cwd, abs);
  return rel && !rel.startsWith("..") ? rel : abs;
}

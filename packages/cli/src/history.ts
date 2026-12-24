import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { userDir } from "@venicode/core";

/**
 * What was typed at the prompt, kept between sessions so that the up arrow
 * and Ctrl-R reach further back than this morning.
 *
 * It is a file of things the user said, in their home folder and readable by
 * them alone. Two kinds of line never go into it: one that begins with a
 * space, which is how a shell is told "not this one", and one that looks as
 * if it holds a key or a token, because people paste those into a prompt.
 */
export const HISTORY_LINES = 500;

export function historyFile(home: string = homedir()): string {
  return join(userDir(home), "history");
}

/** A name that says what follows is a secret, with a value given to it: API_KEY=…, password: …, Bearer …. */
const NAMED = /(?:api[_-]?key|secret|token|passw(?:or)?d|passphrase|credentials?)\w*\s*[=:]\s*["']?[^\s"']{6,}|\b(?:bearer|authorization)\b\s*:?\s+[^\s"']{6,}/i;
/** The shapes keys are handed out in: sk-…, ghp_…, AKIA…, xoxb-…, a JSON web token, a private key. */
const SHAPED = /\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}|\bAKIA[0-9A-Z]{16}\b|\bxox[abprs]-[\w-]{10,}|\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,}|-----BEGIN [A-Z ]*PRIVATE KEY/;
/** A long run of letters and digits with nothing in between: no word and no path looks like that. */
const RUN = /[A-Za-z0-9+_=-]{32,}/g;

/**
 * Does the line look as if it holds a key or a token? Meant to err on the
 * side of yes: a line that is left out costs a few keystrokes, and one that
 * is kept sits in a file for as long as the file does.
 */
export function looksSecret(line: string): boolean {
  if (NAMED.test(line) || SHAPED.test(line)) return true;
  return (line.match(RUN) ?? []).some((run) => /[A-Za-z]/.test(run) && /\d/.test(run));
}

/** Whether a line that was sent goes into the file. */
export function worthKeeping(line: string): boolean {
  return line.trim() !== "" && !line.startsWith(" ") && !looksSecret(line);
}

/** The lines kept so far, oldest first. A file that is missing or damaged is an empty history, not an error. */
export async function readHistory(home: string = homedir()): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(historyFile(home), "utf8");
  } catch {
    return [];
  }
  const lines: string[] = [];
  for (const row of text.split("\n")) {
    if (row.trim() === "") continue;
    try {
      // One message to a row, written as JSON: a message can have several lines of its own.
      const line: unknown = JSON.parse(row);
      if (typeof line === "string") lines.push(line);
    } catch {
      // A row that cannot be read is passed by; the others are still good.
    }
  }
  return lines.slice(-HISTORY_LINES);
}

/**
 * Add a line to the file, unless it is one that is never kept. Returns
 * whether it was written. The file is written anew each time, under another
 * name first, so that it is never half there, and so that it never grows
 * past its last five hundred lines.
 */
export async function rememberLine(line: string, home: string = homedir()): Promise<boolean> {
  if (!worthKeeping(line)) return false;
  const kept = await readHistory(home);
  // The same thing sent twice running is one line to go back to.
  if (kept.at(-1) === line) return false;
  const path = historyFile(home);
  const draft = `${path}.${process.pid}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(draft, [...kept, line].slice(-HISTORY_LINES).map((entry) => JSON.stringify(entry)).join("\n") + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    // The mode given above is cut down by the umask, never widened; this says it outright.
    await chmod(draft, 0o600);
    await rename(draft, path);
    return true;
  } catch {
    // A home folder that cannot be written is no reason to stop a session.
    return false;
  }
}

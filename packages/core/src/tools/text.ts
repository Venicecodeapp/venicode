import { createHash } from "node:crypto";

/** To notice that a file is no longer what the agent last saw. */
export function fingerprint(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

/** Lines the way read shows them, so that every tool shows code alike. */
export function numbered(lines: string[], start: number, maxChars: number): string {
  return lines
    .map((line, i) => {
      const text = line.length > maxChars ? `${line.slice(0, maxChars)}… [truncated]` : line;
      return `${String(start + i + 1).padStart(5, " ")}\t${text}`;
    })
    .join("\n");
}

const usesCrlf = (text: string): boolean => text.includes("\r\n") && !/(^|[^\r])\n/.test(text);
const toCrlf = (text: string): string => text.replace(/\r?\n/g, "\r\n");

/**
 * New contents for a file, in the line endings it already has. Models write
 * "\n"; put into a Windows file as it is, that would change every line.
 */
export function keepLineEndings(existing: string, content: string): string {
  return usesCrlf(existing) ? toCrlf(content) : content;
}

/**
 * Replace a passage, literally: "$&" in new code stays "$&". The edit tool and
 * the preview the user approves both go through here, so they cannot differ.
 */
export function replacePassage(
  text: string,
  oldString: string,
  newString: string,
  all: boolean,
): { text: string; count: number; at: number; inserted: string } {
  const [from, to] = usesCrlf(text) ? [toCrlf(oldString), toCrlf(newString)] : [oldString, newString];
  const parts = from === "" ? [text] : text.split(from);
  const count = parts.length - 1;
  const at = parts[0]!.length;
  if (count === 0) return { text, count, at: -1, inserted: to };
  const next = all ? parts.join(to) : text.slice(0, at) + to + text.slice(at + from.length);
  return { text: next, count, at, inserted: to };
}

const AROUND = 3;
const MAX_SHOWN = 40;
/** A minified file is one line; it must not come back whole after every edit. */
const MAX_CHARS = 400;

/** The changed lines with a few around them, for the model to go on from. */
export function around(text: string, at: number, inserted: string): string {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const first = text.slice(0, at).split("\n").length - 1;
  const last = first + inserted.split("\n").length - 1;
  const from = Math.max(0, first - AROUND);
  const to = Math.min(lines.length, last + AROUND + 1);
  const shown = numbered(lines.slice(from, Math.min(to, from + MAX_SHOWN)), from, MAX_CHARS);
  return to - from > MAX_SHOWN ? `${shown}\n… ${to - from - MAX_SHOWN} more lines` : shown;
}

const squash = (line: string): string => line.replace(/\s+/g, "");

/**
 * What the model was probably looking at when its passage was not found.
 *
 * "Not found, read it again" costs a turn and often ends in the same mistake.
 * Showing the lines that are really there usually settles it at once.
 */
export function closest(text: string, wanted: string): { exceptSpaces: boolean; shown: string } | null {
  const have = text.split(/\r?\n/);
  const want = wanted.split(/\r?\n/).map(squash);
  while (want.length > 0 && want[0] === "") want.shift();
  while (want.length > 0 && want.at(-1) === "") want.pop();
  if (want.length === 0) return null;
  const plain = have.map(squash);
  const show = (at: number): string => numbered(have.slice(at, at + Math.min(want.length, MAX_SHOWN)), at, MAX_CHARS);

  for (let i = 0; i + want.length <= plain.length; i++) {
    if (want.every((line, j) => plain[i + j] === line)) return { exceptSpaces: true, shown: show(i) };
  }

  // Ranked by the first line alone, then the best few by the whole passage:
  // comparing every passage in a long file in full would take seconds.
  const candidates = plain
    .map((line, i) => ({ i, score: likeness(line, want[0]!) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 20)
    .map(({ i }) => ({ i, score: want.reduce((sum, line, j) => sum + likeness(plain[i + j] ?? "", line), 0) / want.length }))
    .sort((a, b) => b.score - a.score);
  const best = candidates[0];
  return best && best.score >= 0.6 ? { exceptSpaces: false, shown: show(best.i) } : null;
}

/** How alike two lines are, 0 to 1, by the pairs of letters they share. */
function likeness(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const pairs = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) pairs.set(a.slice(i, i + 2), (pairs.get(a.slice(i, i + 2)) ?? 0) + 1);
  let shared = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const left = pairs.get(b.slice(i, i + 2)) ?? 0;
    if (left > 0) {
      shared++;
      pairs.set(b.slice(i, i + 2), left - 1);
    }
  }
  return (2 * shared) / (a.length + b.length - 2);
}

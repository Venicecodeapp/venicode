/**
 * `@` plus part of a file's name in the message box.
 *
 * The message goes to the model with `@path` in it as text. Nothing here, or
 * anywhere in the app, opens the file because it was named: the agent reads
 * it with its own tool, under the same rules as any other read.
 */
export interface Mention {
  /** Where the `@` stands in the text. */
  start: number;
  /** What was typed after it, up to the caret. */
  query: string;
}

/** Longer than any name someone types to find a file. */
const LONGEST = 120;

/**
 * The mention the caret is in, or null. An `@` starts one only at the start
 * of the text or after a space, so an e-mail address is left alone, and it
 * ends at the first space.
 */
export function mentionAt(text: string, caret: number): Mention | null {
  const before = text.slice(0, caret);
  const start = before.lastIndexOf("@");
  if (start === -1) return null;
  if (start > 0 && !/\s/.test(before[start - 1]!)) return null;
  const query = before.slice(start + 1);
  if (/\s/.test(query) || query.length > LONGEST) return null;
  return { start, query };
}

/**
 * The text with the mention finished as `@path` and a space after it, and
 * where the caret goes: after that space. What stood behind the caret stays.
 */
export function takeMention(text: string, caret: number, mention: Mention, path: string): { text: string; caret: number } {
  const head = `${text.slice(0, mention.start)}@${path} `;
  // One space between the path and what follows, not two.
  const tail = text.slice(caret).replace(/^ /, "");
  return { text: head + tail, caret: head.length };
}

/** The row that is marked after an arrow key: round and round, and none in an empty list. */
export function step(index: number, by: number, length: number): number {
  return length === 0 ? -1 : (index + by + length) % length;
}

/**
 * What an approval shows of a command, so that nothing of it can hide.
 *
 * The text is the model's, and the model may have been steered by what it
 * read: a harmless-looking command, six hundred spaces, then
 * `; git push --force`. Shown as it is, the end sits far off to the right or
 * below the fold while the dialog looks complete. So a long stretch of
 * nothing is folded into a mark that says how much was there, and a character
 * that cannot be seen is named.
 */
export type Piece =
  | { kind: "text"; text: string }
  /** Stands where something invisible was; `text` says what. */
  | { kind: "gap"; text: string };

/** Spaces in a row before they are folded. Indented code stays as it is. */
const LONG_RUN = 24;
const SPACE = " \\t\\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000";
/** Control characters, and the marks that hide text or change its direction. */
const UNSEEN = "\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff";

/** Three or more blank lines, a long run of spaces, or one character nobody can see. */
const GAP = new RegExp(`(?:\\n[${SPACE}]*){3,}\\n|[${SPACE}]{${LONG_RUN},}|[${UNSEEN}]`, "g");

function describe(gap: string): string {
  if (gap.includes("\n")) return `${gap.split("\n").length - 2} blank lines`;
  if (gap.length >= LONG_RUN) return `${gap.length} spaces`;
  return `hidden character U+${gap.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
}

export function foldGaps(body: string): Piece[] {
  const text = body.replace(/\r\n/g, "\n");
  const pieces: Piece[] = [];
  let last = 0;
  for (const match of text.matchAll(GAP)) {
    const gap = match[0];
    if (match.index > last) pieces.push({ kind: "text", text: text.slice(last, match.index) });
    // The mark for blank lines stands on a line of its own, as they did.
    if (gap.includes("\n")) pieces.push({ kind: "text", text: "\n" }, { kind: "gap", text: describe(gap) }, { kind: "text", text: "\n" });
    else pieces.push({ kind: "gap", text: describe(gap) });
    last = match.index + gap.length;
  }
  if (last < text.length) pieces.push({ kind: "text", text: text.slice(last) });
  return pieces;
}

/**
 * How many lines of a scrolling box are below what is showing. An approval
 * that does not fit says so: what cannot be seen has to be visibly cut.
 */
export function linesBelow(box: { scrollHeight: number; clientHeight: number; scrollTop: number }, lineHeight: number): number {
  const hidden = box.scrollHeight - box.clientHeight - box.scrollTop;
  // A pixel or two is rounding, not text.
  return hidden <= 2 || lineHeight <= 0 ? 0 : Math.ceil(hidden / lineHeight);
}

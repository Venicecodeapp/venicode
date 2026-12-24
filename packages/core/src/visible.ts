/**
 * Text that came from a model, a tool or a file, made safe to put in front of
 * the user.
 *
 * A terminal obeys what it is sent: an escape code can hide the end of a
 * command, repaint the line above it or write to the clipboard, and a
 * direction mark can make a file name read backwards. An approval is only
 * worth something if what is shown is what will run, so every character that
 * acts instead of showing becomes one that shows. Nothing is dropped: a
 * command with an escape code in it should look as odd as it is.
 */
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
/** Marks that change the direction of text, or take up no room at all. */
const DIRECTION = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const UNSEEN = /[\u00AD\u180E\u200B-\u200D\u2060-\u2064\uFEFF]|\uDB40[\uDC00-\uDC7F]/g;

export interface VisibleOptions {
  /**
   * Prose in any language, such as the model's answer: joiners stay, because
   * emoji and several scripts are written with them. Leave it off for
   * anything the user is asked to approve.
   */
  prose?: boolean;
}

export function visible(text: string, opts: VisibleOptions = {}): string {
  const shown = text
    // A Windows line ending is a line ending; a carriage return alone moves the cursor.
    .replace(/\r\n/g, "\n")
    .replace(CONTROL, picture)
    .replace(DIRECTION, named);
  return opts.prose ? shown : shown.replace(UNSEEN, named);
}

/** Unicode keeps a picture for each of the old control characters. */
function picture(ch: string): string {
  const code = ch.charCodeAt(0);
  if (code < 0x20) return String.fromCharCode(0x2400 + code);
  if (code === 0x7f) return "\u2421";
  return named(ch);
}

function named(ch: string): string {
  return `<U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`;
}

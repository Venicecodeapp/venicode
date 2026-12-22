/**
 * Things the model has to know that the user did not type: that it is in plan
 * mode, or that its last changes were undone. They travel at the end of the
 * user's own message, because two user messages in a row are not accepted
 * everywhere.
 */
const MARK = "\n\n[venicode] ";

export function addNote(text: string, note: string): string {
  return `${text}${MARK}${note}`;
}

/** The message as the user typed it, for showing. */
export function withoutNotes(text: string): string {
  const at = text.indexOf(MARK);
  return at === -1 ? text : text.slice(0, at);
}

export const PLAN_NOTE =
  "Plan mode is on. Change nothing: read and search what you need, then answer with a short numbered plan of what " +
  "you would do, which files you would touch and how you would check the result. Ask if something is unclear. " +
  "The user will tell you when to carry it out.";

export const PLAN_OVER_NOTE = "Plan mode is off: you may change files and run commands again.";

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

/** A message venicode sent by itself, with nothing of the user's in it. */
export function isOnlyNote(text: string | null | undefined): boolean {
  return text?.startsWith(MARK) ?? false;
}

export const CUT_OFF_NOTE =
  "Your last message was cut off at the length limit. Carry on from exactly where it stopped. " +
  "If you were about to write a long file, write the first part and add the rest with edit.";

export const DROPPED_NOTE =
  "The connection dropped in the middle of your last message. What arrived is above, and the user has seen it. " +
  "Carry on from exactly where it stops, without repeating any of it. If you had begun a tool call, it did not arrive: make it again.";

export const EMPTY_NOTE =
  "Your last message was empty. If the task is finished, say what you did and how you checked it. " +
  "If it is not, carry on with the next step.";

export const UNCHECKED_NOTE =
  "You changed code and have not run anything since. If the project has a test, a type check or a build that covers " +
  "the change, run it now and fix what fails. If it has none, or you were told not to run anything, say in one " +
  "sentence that the change has not been run.";

export const EXPLORE_NOTE =
  "You are a helper: another agent asked you this and will act on your answer, without seeing what you read. " +
  "You can only search and read. Answer the question itself, with path:line for everything you name and the few lines " +
  "of code that matter. Say what you looked for and did not find. Do not suggest changes unless you were asked to.";

export const PLAN_NOTE =
  "Plan mode is on. Change nothing: read and search what you need, then answer with a short numbered plan of what " +
  "you would do, which files you would touch and how you would check the result. Ask if something is unclear. " +
  "The user will tell you when to carry it out.";

export const PLAN_OVER_NOTE = "Plan mode is off: you may change files and run commands again.";

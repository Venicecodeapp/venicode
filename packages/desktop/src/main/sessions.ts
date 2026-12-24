import { isOnlyNote, withoutNotes } from "@venicode/core";
import type { Message } from "@venicode/venice";
import { toolRow, type ShownTool } from "./toolrows.js";

const isText = (value: unknown): value is string => typeof value === "string";

/** Something said, as the window shows it: who said it, the text, and any pictures. */
export interface ShownSaid {
  role: "user" | "assistant";
  content: string;
  images?: { mediaType: string; data: string }[];
}

/** A line of a session as the window shows it: something said, or a tool that was used. */
export type ShownMessage = ShownSaid | ShownTool;

const PICTURE = /^image\/(?:png|jpeg|webp)$/;

/**
 * What of a record goes on screen: what the user typed, what the model
 * answered, and which tools it used on what, with what came of each. The notes
 * venicode added for the model are not what the user typed, and a record from
 * somewhere else may hold anything in place of text.
 */
export function shownMessages(messages: readonly Message[]): ShownMessage[] {
  const results = new Map<string, Message>();
  for (const message of messages) {
    if (message?.role === "tool" && isText(message.tool_call_id)) results.set(message.tool_call_id, message);
  }

  const shown: ShownMessage[] = [];
  for (const message of messages) {
    if (message?.role === "assistant") {
      if (isText(message.content) && message.content) shown.push({ role: "assistant", content: message.content });
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        shown.push(toolRow(call, isText(call?.id) ? results.get(call.id) : undefined));
      }
    }
    if (message?.role !== "user" || !isText(message.content) || isOnlyNote(message.content)) continue;
    const images = (Array.isArray(message.images) ? message.images : [])
      .filter((image) => isText(image?.mediaType) && PICTURE.test(image.mediaType) && isText(image.data))
      .map(({ mediaType, data }) => ({ mediaType, data }));
    shown.push({ role: "user", content: withoutNotes(message.content), ...(images.length > 0 ? { images } : {}) });
  }
  return shown;
}

/**
 * Where in a record the user's `nth` message stands (counting the ones that
 * are shown, from 0), or null when it is not there or reads differently from
 * `text`. The window counts what it drew; this is the check that it and the
 * record mean the same message before a copy is cut there.
 */
export function placeOfRequest(messages: readonly Message[], nth: number, text: string): number | null {
  let seen = 0;
  for (const [at, message] of messages.entries()) {
    if (message?.role !== "user" || !isText(message.content) || isOnlyNote(message.content)) continue;
    if (seen++ === nth) return withoutNotes(message.content) === text ? at : null;
  }
  return null;
}

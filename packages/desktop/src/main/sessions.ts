import { isOnlyNote, withoutNotes } from "@venicode/core";
import type { Message } from "@venicode/venice";

const isText = (value: unknown): value is string => typeof value === "string";

/** A message as the window shows it: who said it, the text, and any pictures. */
export interface ShownMessage {
  role: "user" | "assistant";
  content: string;
  images?: { mediaType: string; data: string }[];
}

const PICTURE = /^image\/(?:png|jpeg|webp)$/;

/**
 * What of a record goes on screen: what the user typed and what the model
 * answered. The notes venicode added for the model are not what the user
 * typed, and a record from somewhere else may hold anything in place of text.
 */
export function shownMessages(messages: readonly Message[]): ShownMessage[] {
  const shown: ShownMessage[] = [];
  for (const message of messages) {
    if (!isText(message.content)) continue;
    if (message.role === "assistant" && message.content) shown.push({ role: "assistant", content: message.content });
    if (message.role !== "user" || isOnlyNote(message.content)) continue;
    const images = (Array.isArray(message.images) ? message.images : [])
      .filter((image) => isText(image?.mediaType) && PICTURE.test(image.mediaType) && isText(image.data))
      .map(({ mediaType, data }) => ({ mediaType, data }));
    shown.push({ role: "user", content: withoutNotes(message.content), ...(images.length > 0 ? { images } : {}) });
  }
  return shown;
}

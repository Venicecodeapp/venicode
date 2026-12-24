import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { APP_DIR, isOnlyNote, migrateProjectSessions, withoutNotes, type RidottoMeta } from "@venicode/core";
import { isTier, type Message } from "@venicode/venice";

const isText = (value: unknown): value is string => typeof value === "string";
const isDate = (value: unknown): value is string => isText(value) && !Number.isNaN(Date.parse(value));

/**
 * Whether what a meta.json holds is a session record the window can list.
 *
 * Records live in the project folder, and a folder can come from anywhere: a
 * cloned repository may bring a meta.json that is `null`, or one whose fields
 * are not what they should be. `folder` is the name of the folder it was read
 * from; a record that claims another id would be opened somewhere else.
 */
export function isSessionRecord(value: unknown, folder: string): value is RidottoMeta {
  if (typeof value !== "object" || value === null) return false;
  const meta = value as Record<string, unknown>;
  return (
    meta.id === folder &&
    isDate(meta.createdAt) &&
    isDate(meta.updatedAt) &&
    isText(meta.model) &&
    isTier(meta.tier) &&
    isText(meta.task) &&
    typeof meta.turns === "number" && Number.isFinite(meta.turns) && meta.turns >= 0 &&
    (meta.costUsd === undefined || (typeof meta.costUsd === "number" && Number.isFinite(meta.costUsd)))
  );
}

/**
 * The sessions of a project, newest first. One that cannot be read, or is not
 * a record, costs its own entry and nothing else.
 */
export async function listSessions(cwd: string): Promise<RidottoMeta[]> {
  await migrateProjectSessions(cwd);
  const root = join(cwd, APP_DIR, "ridotto");
  let folders: string[];
  try {
    folders = await readdir(root);
  } catch {
    return [];
  }
  const records: RidottoMeta[] = [];
  for (const folder of folders) {
    try {
      const meta: unknown = JSON.parse(await readFile(join(root, folder, "meta.json"), "utf8"));
      if (isSessionRecord(meta, folder)) records.push(meta);
    } catch {
      // A half-written session should not break the listing.
    }
  }
  return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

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

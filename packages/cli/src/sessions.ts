import { isOnlyNote, visible, withoutNotes, type RidottoMeta } from "@venicode/core";
import type { Message } from "@venicode/venice";
import type { PickerItem } from "./tui/picker.js";

/**
 * Sessions as a person reads them: what one is called, how old it is, and
 * what was said in it. Pure functions, so that the list on screen can be
 * checked without a terminal or a clock.
 */

/** Text on one line, safe to print. */
function oneLine(text: string): string {
  return visible(text).replace(/\s+/g, " ").trim();
}

/** What a session is called: the name it was given, or else the first thing asked in it. */
export function sessionName(meta: Pick<RidottoMeta, "title" | "task">): string {
  return oneLine(meta.title || meta.task) || "(nothing was asked)";
}

/** How long ago, in the largest unit that is not zero. */
export function age(iso: string, now: Date): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "some time ago";
  const minutes = Math.max(0, Math.floor((now.getTime() - then) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  if (days < 60) return `${days} ${days === 1 ? "day" : "days"} ago`;
  return `${Math.floor(days / 30)} months ago`;
}

/** Said of a session that came with the project, or whose description was rebuilt. */
export const FOREIGN = "not made on this computer";

/** What follows a session's name in a list. */
export function sessionDetail(meta: RidottoMeta, now: Date): string {
  const parts = [age(meta.updatedAt, now), `${meta.turns} ${meta.turns === 1 ? "turn" : "turns"}`];
  if (meta.forkedFrom) parts.push(`copy of ${meta.forkedFrom}`);
  if (meta.foreign) parts.push(FOREIGN);
  return parts.join(" · ");
}

/** The sessions as a list to pick from, in the order they were given. */
export function sessionItems(metas: RidottoMeta[], now: Date): PickerItem[] {
  return metas.map((meta) => ({ label: sessionName(meta), detail: sessionDetail(meta, now) }));
}

/** A session as `--sessions --json` prints it, for a program that reads the list. */
export interface SessionJson {
  id: string;
  /** The name it was given, or else its first request: what the list shows. */
  name: string;
  createdAt: string;
  updatedAt: string;
  turns: number;
  /** The session this one was copied from, or null. */
  forkedFrom: string | null;
  /** Whether it was made on another computer. */
  foreign: boolean;
}

/** The sessions as `--sessions --json` prints them, in the order they were given. */
export function sessionJson(metas: readonly RidottoMeta[]): SessionJson[] {
  return metas.map((meta) => ({
    id: meta.id,
    name: sessionName(meta),
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    turns: meta.turns,
    forkedFrom: meta.forkedFrom ?? null,
    foreign: meta.foreign === true,
  }));
}

export interface Said {
  /** Where the message stands in the record. */
  index: number;
  /** The message as the user typed it. */
  text: string;
}

/**
 * What the user said in a session, oldest first. Notes that venicode sent by
 * itself are not among them, and a note that went with a message is taken off
 * it: neither was typed by anybody.
 */
export function userMessages(messages: readonly Message[]): Said[] {
  const said: Said[] = [];
  messages.forEach((message, index) => {
    if (message.role !== "user") return;
    const whole = message.content ?? "";
    if (isOnlyNote(whole)) return;
    const text = withoutNotes(whole).trim();
    if (text !== "") said.push({ index, text });
  });
  return said;
}

/** The messages to go back to as a list, newest first: the last one is the likeliest. */
export function rewindItems(said: readonly Said[]): PickerItem[] {
  return [...said].reverse().map((message, i) => ({
    label: oneLine(message.text),
    detail: i === 0 ? "your last message" : `${i + 1} back`,
  }));
}

/** A few names, and how many more there are. */
export function shortList(names: readonly string[], most = 3): string {
  const rest = names.length - most;
  return names.slice(0, most).join(", ") + (rest > 0 ? ` and ${rest} more` : "");
}

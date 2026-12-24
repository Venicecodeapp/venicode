import type { RidottoMeta } from "@venicode/core";

type Listed = Pick<RidottoMeta, "id" | "task" | "title" | "forkedFrom">;

/** What a session is called in the list: the name it was given, else its first request, else its id. */
export function sessionName(meta: Pick<Listed, "id" | "task" | "title">): string {
  return meta.title?.trim() || meta.task?.trim() || meta.id;
}

/**
 * The sessions whose name or first request holds every word that was typed,
 * in the order they came in. Capitals do not matter; nothing typed finds all.
 */
export function findSessions<T extends Listed>(metas: readonly T[], typed: string): T[] {
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...metas];
  return metas.filter((meta) => {
    const text = `${meta.title ?? ""}\n${meta.task ?? ""}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

const LONGEST = 40;

/**
 * The mark on a session that began as a copy of another: "copy of" and the
 * other's name, or that the other one is gone. Null for a session of its own.
 */
export function copyMark(meta: Listed, all: readonly Listed[]): string | null {
  if (!meta.forkedFrom) return null;
  const from = all.find((other) => other.id === meta.forkedFrom);
  if (!from) return "copy of a session that is no longer here";
  const name = sessionName(from);
  return `copy of “${name.length > LONGEST ? `${name.slice(0, LONGEST - 1)}…` : name}”`;
}

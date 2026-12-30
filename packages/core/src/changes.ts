import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { displayPath, isInside, realPath } from "./tools/paths.js";

/**
 * What each task did to the project's files, so that it can be undone.
 *
 * Before `write` or `edit` touches a file, the file as it was is copied into
 * the session's own folder. Undoing puts those copies back. What a shell
 * command did is not covered: there is no knowing what it touched.
 */
interface FileChange {
  /** Relative to the project, or absolute when outside it. */
  path: string;
  /** False when the task created the file. */
  existed: boolean;
  /** The file as the agent last left it; null once a command has removed it. */
  after: string | null;
  /** Somebody else changed it between two of the agent's edits. */
  mixed?: boolean;
  /** Folders that did not exist before the task created the file, outermost first. */
  made?: string[];
}

interface ChangeSet {
  task: string;
  /** The place of the task's request in the session's record. Older records do not say. */
  at?: number;
  files: FileChange[];
  /** Commands the task ran that may have changed something. */
  commands: number;
}

export interface UndoResult {
  /** What the undone task was. */
  task: string;
  /** Put back as they were before the task. */
  restored: string[];
  /** Created by the task, so removed. */
  removed: string[];
  /** Left alone, each with the reason. */
  kept: { path: string; why: string }[];
  commands: number;
}

/** What the tasks from one request on have changed. */
export interface LaterChanges {
  files: string[];
  commands: number;
}

export class Changes {
  private task = "";
  private at: number | undefined;
  private open: { n: number; set: ChangeSet } | null = null;

  constructor(private readonly dir: string, private readonly cwd: string) {}

  /** A new task: what changes from here on is undone as one. */
  begin(task: string, at?: number): void {
    this.task = task;
    this.at = at;
    this.open = null;
  }

  /** Call before writing `content` to `abs`. */
  async record(abs: string, content: string): Promise<void> {
    const { n, set } = await this.current();
    const inside = isInside(realPath(this.cwd), realPath(abs));
    const path = inside ? relative(this.cwd, abs) : abs;
    const before = await contents(abs);

    let file = set.files.find((f) => f.path === path);
    if (!file) {
      const made = before === null && inside ? (await missingFolders(abs)).map((folder) => relative(this.cwd, folder)) : [];
      file = { path, existed: before !== null, after: null, ...(made.length > 0 ? { made } : {}) };
      if (before !== null) await writeFile(this.copy(n, set.files.length), before);
      set.files.push(file);
    } else if (fingerprint(before) !== file.after) {
      file.mixed = true;
    }
    file.after = fingerprint(content);
    // On disk before the file itself changes, so a crash cannot lose the copy.
    await this.save(n, set);
  }

  /** Run a command whose effects cannot be known, and take note of it. */
  async around<T>(run: () => Promise<T>): Promise<T> {
    const { n, set } = await this.current();
    set.commands++;
    await this.save(n, set);
    // As the files are now, before the command: one the user has edited in the
    // meantime is theirs, whatever the command goes on to do to it.
    const asLeft = await Promise.all(set.files.map(async (file) => (await this.print(file)) === file.after));
    try {
      return await run();
    } finally {
      // A formatter run over a file the agent has just written is part of the
      // same task, not somebody else's change to it.
      for (const [i, file] of set.files.entries()) {
        if (asLeft[i]) file.after = await this.print(file);
        else file.mixed = true;
      }
      if (set.files.length > 0) await this.save(n, set);
    }
  }

  /** How many tasks can be undone. */
  async count(): Promise<number> {
    return (await this.numbers()).length;
  }

  /** Undo the last task that is still on record. Null when there is none. */
  async undo(): Promise<UndoResult | null> {
    const n = (await this.numbers()).at(-1);
    if (n === undefined) return null;
    const set = await this.read(n);
    const result: UndoResult = { task: set.task, restored: [], removed: [], kept: [], commands: set.commands };

    for (const [i, file] of set.files.entries()) {
      const abs = resolve(this.cwd, file.path);
      const shown = displayPath(this.cwd, abs);
      // One file that cannot be put back is said so and passed by. It must not
      // stop the others, or leave this task in the way of every earlier one.
      try {
        await this.putBack(n, i, file, abs, shown, result);
      } catch (err) {
        result.kept.push({ path: shown, why: `it could not be put back: ${reason(err)}` });
      }
    }

    // The folders made for the files that are gone go too, where they are
    // empty now: deepest first, since two files may have shared one.
    const made = new Set(set.files.flatMap((file) => file.made ?? []));
    for (const folder of [...made].sort((a, b) => b.length - a.length)) {
      const abs = resolve(this.cwd, folder);
      if (!this.offLimits(abs)) await rmdir(abs).catch(() => undefined);
    }

    await rm(this.manifest(n), { force: true });
    for (const i of set.files.keys()) await rm(this.copy(n, i), { force: true });
    this.open = null;
    return result;
  }

  /** What the tasks whose request stands at `place` or after it have changed. */
  async from(place: number): Promise<LaterChanges> {
    const files = new Set<string>();
    let commands = 0;
    for (const n of (await this.numbers()).reverse()) {
      const set = await this.read(n);
      if (set.at === undefined || set.at < place) break;
      for (const file of set.files) files.add(displayPath(this.cwd, resolve(this.cwd, file.path)));
      commands += set.commands;
    }
    return { files: [...files].sort(), commands };
  }

  /** Undo those tasks, the last one first, as one. Null when there are none. */
  async undoFrom(place: number): Promise<UndoResult | null> {
    const ends = new Map<string, { how: "restored" | "removed" } | { how: "kept"; why: string }>();
    let task: string | null = null;
    let commands = 0;
    for (;;) {
      const n = (await this.numbers()).at(-1);
      const at = n === undefined ? undefined : (await this.read(n)).at;
      if (at === undefined || at < place) break;
      const result = (await this.undo())!;
      task = result.task;
      commands += result.commands;
      // A file that several tasks changed ends as the earliest of them left it.
      for (const path of result.restored) ends.set(path, { how: "restored" });
      for (const path of result.removed) ends.set(path, { how: "removed" });
      for (const { path, why } of result.kept) ends.set(path, { how: "kept", why });
    }
    if (task === null) return null;
    const result: UndoResult = { task, restored: [], removed: [], kept: [], commands };
    for (const [path, end] of ends) {
      if (end.how === "kept") result.kept.push({ path, why: end.why });
      else result[end.how].push(path);
    }
    return result;
  }

  /** Give another session the records of the tasks before `place`, or all of them. */
  async copyTo(other: Changes, place?: number): Promise<void> {
    for (const n of await this.numbers()) {
      const set = await this.read(n);
      if (place !== undefined && (set.at === undefined || set.at >= place)) continue;
      await mkdir(other.dir, { recursive: true });
      for (const [i, file] of set.files.entries()) {
        // One that is gone is said to be gone when it is needed.
        if (file.existed) await copyFile(this.copy(n, i), other.copy(n, i)).catch(() => undefined);
      }
      await other.save(n, set);
    }
  }

  private async read(n: number): Promise<ChangeSet> {
    return JSON.parse(await readFile(this.manifest(n), "utf8")) as ChangeSet;
  }

  private async putBack(n: number, i: number, file: FileChange, abs: string, shown: string, result: UndoResult): Promise<void> {
    const why = this.offLimits(abs);
    if (why) {
      result.kept.push({ path: shown, why });
      return;
    }
    const now = await contents(abs);
    const before = file.existed ? await contents(this.copy(n, i)) : null;
    if (file.existed && before === null) {
      result.kept.push({ path: shown, why: "the copy of it is gone" });
    } else if (fingerprint(now) === fingerprint(before)) {
      return; // the write never happened, or it was put back already
    } else if (file.mixed || fingerprint(now) !== file.after) {
      result.kept.push({ path: shown, why: "it has been changed since" });
    } else if (before === null) {
      await unlink(abs);
      result.removed.push(shown);
    } else {
      // A command may have moved the folder away after the edit.
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, before);
      result.restored.push(shown);
    }
  }

  /** The file as it is now, as a fingerprint. Unreadable counts as changed by somebody. */
  private async print(file: FileChange): Promise<string | null> {
    try {
      return fingerprint(await contents(resolve(this.cwd, file.path)));
    } catch {
      return "unreadable";
    }
  }

  /**
   * The record lies in the project folder, so it may have come with a
   * repository. It must not become a way to write anywhere else, or to plant
   * a Git hook.
   */
  private offLimits(abs: string): string | null {
    const root = realPath(this.cwd);
    const real = realPath(abs);
    if (!isInside(root, real)) return "it is outside the project";
    if (relative(root, real).split(/[\\/]/)[0]!.toLowerCase() === ".git") return "it belongs to Git";
    return null;
  }

  private async current(): Promise<{ n: number; set: ChangeSet }> {
    if (!this.open) {
      await mkdir(this.dir, { recursive: true });
      const n = ((await this.numbers()).at(-1) ?? 0) + 1;
      this.open = { n, set: { task: this.task, ...(this.at !== undefined ? { at: this.at } : {}), files: [], commands: 0 } };
    }
    return this.open;
  }

  private async numbers(): Promise<number[]> {
    const names = await readdir(this.dir).catch(() => []);
    return names
      .flatMap((name) => /^(\d+)\.json$/.exec(name)?.[1] ?? [])
      .map(Number)
      .sort((a, b) => a - b);
  }

  private manifest(n: number): string {
    return join(this.dir, `${n}.json`);
  }

  private copy(n: number, i: number): string {
    return join(this.dir, `${n}-${i}.before`);
  }

  private async save(n: number, set: ChangeSet): Promise<void> {
    await writeFile(this.manifest(n), JSON.stringify(set, null, 2), "utf8");
  }
}

/** Null when there is no such file, or the folder it was in is gone or is a file now. */
async function contents(abs: string): Promise<Buffer | null> {
  try {
    return await readFile(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

/** The folders on the way to `abs` that are not there yet, outermost first. */
async function missingFolders(abs: string): Promise<string[]> {
  const missing: string[] = [];
  let folder = dirname(abs);
  while (!(await stat(folder).then(() => true, () => false))) {
    missing.unshift(folder);
    const up = dirname(folder);
    if (up === folder) break;
    folder = up;
  }
  return missing;
}

function reason(err: unknown): string {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "EACCES" || code === "EPERM") return "no permission to write there";
  if (code === "EISDIR") return "a folder has taken its place";
  return (err as Error).message;
}

function fingerprint(content: Buffer | string | null): string | null {
  return content === null ? null : createHash("sha256").update(content).digest("hex");
}

/** What an undo did, in words. */
export function describeUndo(result: UndoResult | null): string {
  if (!result) return "Nothing to undo in this session.";
  const { restored, removed, kept, commands } = result;
  const task = `"${result.task.length > 60 ? `${result.task.slice(0, 59)}…` : result.task}"`;
  const lines: string[] = [];
  if (restored.length + removed.length > 0) lines.push(`Undid ${task}`);
  else if (kept.length === 0) lines.push(`${task} left no file changes to undo. Undo again for the task before it.`);
  else lines.push(`Could not undo ${task}`);
  lines.push(...eachFile(result));
  if (commands > 0) {
    lines.push(`${commands === 1 ? "A command it ran is" : `${commands} commands it ran are`} not undone.`);
  }
  return lines.join("\n");
}

/** What became of the files when going back to an earlier message took them along, in words. */
export function describePutBack(result: UndoResult | null): string {
  if (!result) return "No files had to be put back.";
  const { restored, removed, kept, commands } = result;
  const lines = [
    restored.length + removed.length > 0
      ? "Files are as they were before that message:"
      : kept.length > 0 ? "The files could not be put back:" : "The files were already as they were before that message.",
    ...eachFile(result),
  ];
  if (commands > 0) lines.push(`What ${commands === 1 ? "a command" : `${commands} commands`} did since then is not undone.`);
  return lines.join("\n");
}

function eachFile({ restored, removed, kept }: UndoResult): string[] {
  return [
    ...restored.map((path) => `  restored  ${path}`),
    ...removed.map((path) => `  removed   ${path}`),
    ...kept.map(({ path, why }) => `  left      ${path} (${why})`),
  ];
}

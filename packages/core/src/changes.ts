import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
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
}

interface ChangeSet {
  task: string;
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

export class Changes {
  private task = "";
  private open: { n: number; set: ChangeSet } | null = null;

  constructor(private readonly dir: string, private readonly cwd: string) {}

  /** A new task: what changes from here on is undone as one. */
  begin(task: string): void {
    this.task = task;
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
      file = { path, existed: before !== null, after: null };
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
    try {
      return await run();
    } finally {
      // A formatter run over a file the agent has just written is part of the
      // same task, not somebody else's change to it.
      for (const file of set.files) file.after = fingerprint(await contents(resolve(this.cwd, file.path)));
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
    const set = JSON.parse(await readFile(this.manifest(n), "utf8")) as ChangeSet;
    const result: UndoResult = { task: set.task, restored: [], removed: [], kept: [], commands: set.commands };

    for (const [i, file] of set.files.entries()) {
      const abs = resolve(this.cwd, file.path);
      const shown = displayPath(this.cwd, abs);
      const why = this.offLimits(abs);
      if (why) {
        result.kept.push({ path: shown, why });
        continue;
      }
      const now = await contents(abs);
      const before = file.existed ? await contents(this.copy(n, i)) : null;
      if (file.existed && before === null) {
        result.kept.push({ path: shown, why: "the copy of it is gone" });
      } else if (fingerprint(now) === fingerprint(before)) {
        continue; // the write never happened, or it was put back already
      } else if (file.mixed || fingerprint(now) !== file.after) {
        result.kept.push({ path: shown, why: "it has been changed since" });
      } else if (before === null) {
        await unlink(abs);
        result.removed.push(shown);
      } else {
        await writeFile(abs, before);
        result.restored.push(shown);
      }
    }

    await rm(this.manifest(n), { force: true });
    for (const i of set.files.keys()) await rm(this.copy(n, i), { force: true });
    this.open = null;
    return result;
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
      this.open = { n, set: { task: this.task, files: [], commands: 0 } };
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

/** Null when there is no such file. */
async function contents(abs: string): Promise<Buffer | null> {
  try {
    return await readFile(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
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
  for (const path of restored) lines.push(`  restored  ${path}`);
  for (const path of removed) lines.push(`  removed   ${path}`);
  for (const { path, why } of kept) lines.push(`  left      ${path} (${why})`);
  if (commands > 0) {
    lines.push(`${commands === 1 ? "A command it ran is" : `${commands} commands it ran are`} not undone.`);
  }
  return lines.join("\n");
}

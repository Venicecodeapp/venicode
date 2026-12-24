import { appendFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { weakensTier, type Message, type PrivacyTier } from "@venicode/venice";
import { APP_DIR, migrateProjectSessions } from "./appdir.js";
import { Changes, type UndoResult } from "./changes.js";

export interface RidottoMeta {
  id: string;
  createdAt: string;
  updatedAt: string;
  cwd: string;
  model: string;
  tier: string;
  /** The first thing the user asked, so a session list is readable. */
  task: string;
  turns: number;
  /** What Venice charged for it, in US dollars, when that is known. */
  costUsd?: number;
  /** For the model, to go with the next message: its changes were undone. */
  note?: string;
}

/**
 * The summary that stands in for the older part of a session when it is sent.
 * Kept next to the record so that reopening a long session does not pay for
 * the same summary again: `folded` messages from the start of the record are
 * covered by `summary`, apart from the system prompt and the first request.
 */
export interface SavedLedger {
  folded: number;
  summary: string;
  /** How large what is sent was just after, in estimated tokens. */
  after: number;
}

const ROOT = join(APP_DIR, "ridotto");

/**
 * daybook — the append-only record of a session, as a Venetian merchant kept
 * their giornale: everything, in order, never rewritten. What gets sent to the
 * model later is the compacted ledger (M4); this file stays complete on disk.
 */
export class Daybook {
  /** Serialises appends: concurrent tool results must not interleave mid-line. */
  private queue: Promise<void> = Promise.resolve();
  /** What each task did to the project's files. */
  readonly changes: Changes;
  /** The summary in use when the session was last open, if it had one. */
  ledger: SavedLedger | null = null;

  private constructor(
    readonly id: string,
    readonly dir: string,
    cwd: string,
    private meta: RidottoMeta,
    readonly messages: Message[],
  ) {
    this.changes = new Changes(join(dir, "undo"), cwd);
  }

  static newId(now = new Date()): string {
    const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");
    return `${stamp}-${randomBytes(2).toString("hex")}`;
  }

  static async create(cwd: string, init: Omit<RidottoMeta, "id" | "createdAt" | "updatedAt" | "turns">): Promise<Daybook> {
    await migrateProjectSessions(cwd);
    const id = Daybook.newId();
    const dir = join(cwd, ROOT, id);
    await mkdir(dir, { recursive: true });
    await keepOutOfGit(cwd);
    const now = new Date().toISOString();
    const meta: RidottoMeta = { ...init, id, createdAt: now, updatedAt: now, turns: 0 };
    await writeFile(join(dir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
    return new Daybook(id, dir, cwd, meta, []);
  }

  /** Reopen a session, replaying its messages so the agent keeps its memory. */
  static async open(cwd: string, id: string): Promise<Daybook> {
    await migrateProjectSessions(cwd);
    const dir = folderOf(cwd, id);
    const meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8")) as RidottoMeta;
    const messages = await readMessages(join(dir, "daybook.jsonl"));
    await keepOutOfGit(cwd);
    const daybook = new Daybook(id, dir, cwd, meta, messages);
    daybook.ledger = await readLedger(join(dir, "ledger.json"), messages.length);
    return daybook;
  }

  /** Delete a session for good, with everything recorded in it. */
  static async remove(cwd: string, id: string): Promise<void> {
    await rm(folderOf(cwd, id), { recursive: true, force: true });
  }

  static async list(cwd: string): Promise<RidottoMeta[]> {
    await migrateProjectSessions(cwd);
    let ids: string[];
    try {
      ids = await readdir(join(cwd, ROOT));
    } catch {
      return [];
    }
    const metas: RidottoMeta[] = [];
    for (const id of ids) {
      try {
        metas.push(JSON.parse(await readFile(join(cwd, ROOT, id, "meta.json"), "utf8")) as RidottoMeta);
      } catch {
        // A half-written session should not break the listing.
      }
    }
    return metas.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  static async latest(cwd: string): Promise<Daybook | null> {
    const [newest] = await Daybook.list(cwd);
    return newest ? Daybook.open(cwd, newest.id) : null;
  }

  append(message: Message): Promise<void> {
    this.messages.push(message);
    this.queue = this.queue.then(() =>
      appendFile(join(this.dir, "daybook.jsonl"), `${JSON.stringify(message)}\n`, "utf8"),
    );
    return this.queue;
  }

  async setTurns(turns: number): Promise<void> {
    this.meta = { ...this.meta, turns, updatedAt: new Date().toISOString() };
    await this.saveMeta();
  }

  async setCost(costUsd: number): Promise<void> {
    this.meta = { ...this.meta, costUsd };
    await this.saveMeta();
  }

  /** Undo the last task's changes to files, and have the model told. */
  async undo(): Promise<UndoResult | null> {
    const result = await this.changes.undo();
    const back = result ? [...result.restored, ...result.removed] : [];
    if (back.length > 0) {
      const note = `The user undid what you did for "${result!.task}". As they were before it: ${back.join(", ")}. Read them again before you edit.`;
      this.meta = { ...this.meta, note: [this.meta.note, note].filter(Boolean).join(" ") };
      await this.saveMeta();
    }
    return result;
  }

  /** The note waiting for the model, once. */
  async takeNote(): Promise<string | null> {
    const { note, ...meta } = this.meta;
    if (!note) return null;
    this.meta = meta;
    await this.saveMeta();
    return note;
  }

  /**
   * Remember the strongest tier this session has run at. Without it, work done
   * at `tee` in a session that began at `private` could be resumed, and so
   * resent, at `private`.
   */
  async raiseTier(tier: PrivacyTier): Promise<void> {
    if (!weakensTier(tier, this.meta.tier as PrivacyTier)) return;
    this.meta = { ...this.meta, tier };
    await this.saveMeta();
  }

  /** Remember the summary, so the next process to open this session can go on from it. */
  async saveLedger(ledger: SavedLedger): Promise<void> {
    this.ledger = ledger;
    await writeFile(join(this.dir, "ledger.json"), JSON.stringify(ledger), "utf8");
  }

  private async saveMeta(): Promise<void> {
    await writeFile(join(this.dir, "meta.json"), JSON.stringify(this.meta, null, 2), "utf8");
  }

  /** Wait for every queued append to land. Call before exiting. */
  async flush(): Promise<void> {
    await this.queue;
  }

  get info(): RidottoMeta {
    return this.meta;
  }
}

/** An id is one folder name. It must not lead anywhere else, least of all when deleting. */
function folderOf(cwd: string, id: string): string {
  if (!/^[\w-]+$/.test(id)) throw new Error(`"${id}" is not a session.`);
  return join(cwd, ROOT, id);
}

/**
 * Transcripts hold file contents and command output, so they should not end
 * up in a commit. The folder ignores itself; the project's own .gitignore is
 * left alone.
 */
async function keepOutOfGit(cwd: string): Promise<void> {
  try {
    await writeFile(join(cwd, ROOT, ".gitignore"), "*\n", { encoding: "utf8", flag: "wx" });
  } catch {
    // Already there, or the folder is read-only: neither should stop a session.
  }
}

/** Null for no summary, and for one that cannot belong to this record. */
async function readLedger(path: string, recorded: number): Promise<SavedLedger | null> {
  try {
    const { folded, summary, after } = JSON.parse(await readFile(path, "utf8")) as Partial<SavedLedger>;
    if (!Number.isInteger(folded) || typeof summary !== "string" || summary === "") return null;
    if (folded! < 1 || folded! > recorded) return null;
    return { folded: folded!, summary, after: typeof after === "number" && after > 0 ? after : 0 };
  } catch {
    return null;
  }
}

async function readMessages(path: string): Promise<Message[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return [];
  }
  const out: Message[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as Message);
    } catch {
      // A torn final line (killed mid-write) costs one message, not the session.
    }
  }
  return out;
}

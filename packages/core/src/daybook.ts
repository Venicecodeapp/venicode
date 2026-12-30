import { appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { unlinkSync } from "node:fs";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { isTier, weakensTier, type Message, type PrivacyTier } from "@venicode/venice";
import { APP_DIR, migrateProjectSessions, userDir } from "./appdir.js";
import { Changes, type UndoResult } from "./changes.js";
import { asTokensUsed, type TokensUsed } from "./use.js";
import { isOnlyNote, withoutNotes } from "./notes.js";

export interface RidottoMeta {
  id: string;
  createdAt: string;
  updatedAt: string;
  cwd: string;
  model: string;
  tier: string;
  /** The first thing the user asked, so a session list is readable. */
  task: string;
  /** A name the user gave it, shown in place of the first request. */
  title?: string;
  /** The session this one was copied from. */
  forkedFrom?: string;
  turns: number;
  /** What Venice charged for it, in US dollars, when that is known. */
  costUsd?: number;
  /** The tokens it has used, by kind. */
  used?: TokensUsed;
  /** For the model, to go with the next message: its changes were undone. */
  note?: string;
  /** Proof that this copy of venicode made the session; see `sealOf`. */
  seal?: string;
  /**
   * The session was not made by this user on this computer: it came with the
   * project, or its description was lost and rebuilt from the record. Never
   * stored; worked out each time the session is read.
   */
  foreign?: true;
}

export interface DaybookOptions {
  /** Defaults to the user's home folder; the key for seals is ~/.venicode/sessions.key. */
  home?: string;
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
  /** This process has the session's lock. */
  private held = false;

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

  static async create(
    cwd: string,
    init: Omit<RidottoMeta, "id" | "createdAt" | "updatedAt" | "turns" | "seal" | "foreign">,
    opts: DaybookOptions = {},
  ): Promise<Daybook> {
    await migrateProjectSessions(cwd);
    const id = Daybook.newId();
    const dir = join(cwd, ROOT, id);
    await mkdir(dir, { recursive: true });
    await keepOutOfGit(cwd);
    const now = new Date().toISOString();
    const seal = await sealOf(id, opts, true);
    const meta: RidottoMeta = { ...init, id, createdAt: now, updatedAt: now, turns: 0, ...(seal ? { seal } : {}) };
    await writeFile(join(dir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
    return new Daybook(id, dir, cwd, meta, []);
  }

  /** Reopen a session, replaying its messages so the agent keeps its memory. */
  static async open(cwd: string, id: string, opts: DaybookOptions = {}): Promise<Daybook> {
    await migrateProjectSessions(cwd);
    const dir = folderOf(cwd, id);
    const meta = await readMeta(cwd, id, opts);
    if (!meta) throw new Error(`The session ${id} has no record that can be read.`);
    const messages = await readMessages(join(dir, "daybook.jsonl"));
    await keepOutOfGit(cwd);
    const daybook = new Daybook(id, dir, cwd, meta, messages);
    daybook.ledger = await readLedger(join(dir, "ledger.json"), messages.length);
    return daybook;
  }

  /**
   * A new session that starts as a copy of another, whole or up to a point.
   * The record is never rewritten, so going back in a conversation is this:
   * a copy that ends earlier, with the original left as it was. `upTo` counts
   * messages; a cut never lands between a call and its results. The copies
   * that undo needs come along for the tasks that are in it, so they can be
   * undone from either session.
   */
  static async fork(cwd: string, id: string, opts: DaybookOptions & { upTo?: number; title?: string } = {}): Promise<Daybook> {
    const from = await Daybook.open(cwd, id, opts);
    let end = Math.max(0, Math.min(opts.upTo ?? from.messages.length, from.messages.length));
    while (end > 0 && end < from.messages.length && from.messages[end]!.role === "tool") end--;
    const kept = from.messages.slice(0, end);
    const { id: _id, createdAt: _c, updatedAt: _u, turns: _t, seal: _s, foreign: _f, note: _n, costUsd: _cost, used: _used, ...rest } = from.info;
    // Cut before the first request, the copy is about whatever is asked next.
    const task = kept.some((m) => m.role === "user") ? rest.task : "";
    const copy = await Daybook.create(cwd, { ...rest, task, forkedFrom: id, ...(opts.title ? { title: opts.title } : {}) }, opts);
    if (kept.length > 0) {
      await writeFile(join(copy.dir, "daybook.jsonl"), kept.map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");
      copy.messages.push(...kept);
    }
    if (from.ledger && from.ledger.folded <= kept.length) await copy.saveLedger(from.ledger);
    await from.changes.copyTo(copy.changes, opts.upTo);
    await copy.setTurns(kept.filter((m) => m.role === "assistant").length);
    return copy;
  }

  /** Delete a session for good, with everything recorded in it. */
  static async remove(cwd: string, id: string): Promise<void> {
    await rm(folderOf(cwd, id), { recursive: true, force: true });
  }

  static async list(cwd: string, opts: DaybookOptions = {}): Promise<RidottoMeta[]> {
    await migrateProjectSessions(cwd);
    let ids: string[];
    try {
      ids = await readdir(join(cwd, ROOT));
    } catch {
      return [];
    }
    const metas: RidottoMeta[] = [];
    for (const id of ids) {
      // A folder that is no session, or one with nothing in it, is passed by.
      const meta = /^[\w-]+$/.test(id) ? await readMeta(cwd, id, opts).catch(() => null) : null;
      if (meta) metas.push(meta);
    }
    return metas.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * The newest session of the user's own. One that came with the project is
   * never picked without being named: "carry on where we left off" must not
   * mean carrying on a conversation somebody else wrote.
   */
  static async latest(cwd: string, opts: DaybookOptions = {}): Promise<Daybook | null> {
    const newest = (await Daybook.list(cwd, opts)).find((meta) => !meta.foreign);
    return newest ? Daybook.open(cwd, newest.id, opts) : null;
  }

  append(message: Message): Promise<void> {
    this.messages.push(message);
    if (!this.meta.task && message.role === "user" && !isOnlyNote(message.content)) {
      const asked = withoutNotes(message.content ?? "");
      // Written with the next save of the description, which every turn makes.
      if (asked) this.meta = { ...this.meta, task: asked };
    }
    const written = this.queue.then(async () => {
      await this.hold();
      await appendFile(join(this.dir, "daybook.jsonl"), `${JSON.stringify(message)}\n`, "utf8");
    });
    // One failed write must not fail every write after it.
    this.queue = written.catch(() => undefined);
    return written;
  }

  /**
   * Take the session for this process before the first write, or say who has
   * it. Two programs writing one record leave a conversation neither of them
   * had: each one's tool results land between the other's messages.
   */
  private async hold(): Promise<void> {
    if (this.held) return;
    const path = join(this.dir, "lock");
    const mine = JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString() });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await writeFile(path, mine, { encoding: "utf8", flag: "wx" });
        this.held = true;
        heldLocks.add(path);
        // Ours to write now, so this is the moment to mend what a kill left.
        await endLastLine(join(this.dir, "daybook.jsonl"));
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") return; // a read-only folder cannot be locked, or written
      }
      const holder = await lockHolder(path);
      if (holder === "us") {
        this.held = true;
        return;
      }
      if (holder !== null) {
        throw new Error(
          `This session is open in another venicode (process ${holder}). Carry on there, or start a new session here. ` +
            `If no other venicode is running, delete ${path}.`,
        );
      }
      // Left behind by a process that is gone.
      await rm(path, { force: true });
    }
  }

  /** Give the session up, so another process may write to it. */
  async close(): Promise<void> {
    await this.queue;
    if (!this.held) return;
    const path = join(this.dir, "lock");
    this.held = false;
    if (heldLocks.delete(path)) await rm(path, { force: true });
  }

  async setTurns(turns: number): Promise<void> {
    this.meta = { ...this.meta, turns, updatedAt: new Date().toISOString() };
    await this.saveMeta();
  }

  /** Name the session, or pass nothing to go back to showing its first request. */
  async setTitle(title?: string): Promise<void> {
    const { title: _old, ...meta } = this.meta;
    const name = title?.replace(/\s+/g, " ").trim().slice(0, 120);
    this.meta = name ? { ...meta, title: name } : meta;
    await this.saveMeta();
  }

  async setCost(costUsd: number | null, used?: TokensUsed): Promise<void> {
    this.meta = { ...this.meta, ...(costUsd !== null ? { costUsd } : {}), ...(used ? { used } : {}) };
    await this.saveMeta();
  }

  /** Undo the last task's changes to files, and have the model told. */
  async undo(): Promise<UndoResult | null> {
    const result = await this.changes.undo();
    if (result) await this.tellUndone(`what you did for "${result.task}"`, result);
    return result;
  }

  /**
   * Put files back as they were before the message at this place in the
   * record, and have the model of this session told. Null when no task from
   * there on changed any.
   */
  async undoFrom(place: number): Promise<UndoResult | null> {
    const result = await this.changes.undoFrom(place);
    if (result) await this.tellUndone(`everything you did from "${result.task}" on`, result);
    return result;
  }

  private async tellUndone(what: string, { restored, removed }: UndoResult): Promise<void> {
    const back = [...restored, ...removed];
    if (back.length === 0) return;
    const note = `The user undid ${what}. As they were before it: ${back.join(", ")}. Read them again before you edit.`;
    this.meta = { ...this.meta, note: [this.meta.note, note].filter(Boolean).join(" ") };
    await this.saveMeta();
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

  /**
   * Through the same queue as the record, and by way of a second file: a
   * description written by two tool results at once, or cut short by a kill,
   * used to end as half of one and half of another, and the session vanished
   * from the list.
   */
  private saveMeta(): Promise<void> {
    const written = this.queue.then(async () => {
      const { foreign: _never, ...stored } = this.meta;
      const path = join(this.dir, "meta.json");
      const draft = `${path}.${process.pid}.tmp`;
      await writeFile(draft, JSON.stringify(stored, null, 2), "utf8");
      // Windows will not always rename onto a file somebody has open, so it
      // is tried a few times before the description is written in place.
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(draft, path);
          break;
        } catch {
          if (attempt < 8) {
            await new Promise((done) => setTimeout(done, 10 * (attempt + 1)));
            continue;
          }
          await writeFile(path, JSON.stringify(stored, null, 2), "utf8");
          await rm(draft, { force: true });
          break;
        }
      }
    });
    this.queue = written.catch(() => undefined);
    return written;
  }

  /** Wait for every queued append to land. Call before exiting. */
  async flush(): Promise<void> {
    await this.queue;
  }

  get info(): RidottoMeta {
    return this.meta;
  }
}

/** Locks this process holds, given up when it exits however it exits. */
const heldLocks = new Set<string>();
process.once("exit", () => {
  for (const path of heldLocks) {
    try {
      unlinkSync(path);
    } catch {
      // Gone already.
    }
  }
});

/** A lock from another computer cannot be checked; it counts for this long. */
const UNCHECKED_LOCK_MS = 15 * 60_000;

/** "us", the process that has the lock, or null when nobody has it any more. */
async function lockHolder(path: string): Promise<number | "us" | null> {
  let lock: { pid?: unknown; host?: unknown };
  try {
    lock = JSON.parse(await readFile(path, "utf8")) as typeof lock;
  } catch {
    return null;
  }
  if (typeof lock?.pid !== "number" || !Number.isInteger(lock.pid) || lock.pid <= 0) return null;
  if (lock.host !== hostname()) {
    const age = Date.now() - (await stat(path).then((info) => info.mtimeMs, () => 0));
    return age < UNCHECKED_LOCK_MS ? lock.pid : null;
  }
  if (lock.pid === process.pid) return "us";
  try {
    process.kill(lock.pid, 0);
    return lock.pid;
  } catch (err) {
    // No permission to signal it means it is there.
    return (err as NodeJS.ErrnoException).code === "EPERM" ? lock.pid : null;
  }
}

/**
 * A mark only this user's venicode can make: the session's id, signed with a
 * key that lives in the home folder and never in a project.
 *
 * Sessions are kept in the project, so a cloned repository can bring some of
 * its own: a conversation the user never had, in which "the user" has already
 * agreed to things. A session without a valid seal is still readable, but it
 * is labelled, never resumed unless named, and never trusted with a weaker
 * privacy tier than the default.
 */
async function sealOf(id: string, opts: DaybookOptions, create: boolean): Promise<string | null> {
  const dir = userDir(opts.home ?? homedir());
  const path = join(dir, "sessions.key");
  let key = await readFile(path, "utf8").then((text) => text.trim(), () => "");
  if (!/^[0-9a-f]{64}$/.test(key)) {
    if (!create) return null;
    key = randomBytes(32).toString("hex");
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(path, `${key}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    } catch {
      // Another process wrote it first, or the home folder cannot be written.
      key = await readFile(path, "utf8").then((text) => text.trim(), () => "");
      if (!/^[0-9a-f]{64}$/.test(key)) return null;
    }
  }
  return createHmac("sha256", Buffer.from(key, "hex")).update(id).digest("hex");
}

async function isOurs(meta: RidottoMeta, opts: DaybookOptions): Promise<boolean> {
  if (typeof meta.seal !== "string") return false;
  const expected = await sealOf(meta.id, opts, false);
  if (!expected || expected.length !== meta.seal.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(meta.seal));
}

/**
 * A session's description, checked. One that cannot be read is rebuilt from
 * the record, so the session is not lost with it. Null when there is nothing
 * to rebuild it from.
 */
async function readMeta(cwd: string, id: string, opts: DaybookOptions): Promise<RidottoMeta | null> {
  const dir = folderOf(cwd, id);
  let meta: RidottoMeta | null = null;
  try {
    meta = wellFormed(JSON.parse(await readFile(join(dir, "meta.json"), "utf8")), id, cwd);
  } catch {
    // Torn, or not there.
  }
  meta ??= await rebuiltMeta(dir, id, cwd);
  if (!meta) return null;
  if (await isOurs(meta, opts)) return meta;
  // Not ours: its word on how private it must be counts only when it asks for more.
  const tier = isTier(meta.tier) && !weakensTier(DEFAULT_TIER, meta.tier) ? meta.tier : DEFAULT_TIER;
  return { ...meta, tier, foreign: true };
}

const DEFAULT_TIER: PrivacyTier = "private";

/** The fields every reader relies on, as the types they rely on. Anything else is dropped. */
function wellFormed(value: unknown, id: string, cwd: string): RidottoMeta | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const text = (field: unknown, fallback: string): string => (typeof field === "string" ? field : fallback);
  const when = (field: unknown): string | null => (typeof field === "string" && !Number.isNaN(Date.parse(field)) ? field : null);
  const createdAt = when(v.createdAt) ?? timeOfId(id);
  return {
    // The folder says which session it is, and where; the file does not get a say.
    id,
    cwd,
    createdAt,
    updatedAt: when(v.updatedAt) ?? createdAt,
    model: text(v.model, ""),
    tier: text(v.tier, DEFAULT_TIER),
    task: text(v.task, ""),
    ...(typeof v.title === "string" && v.title.trim() ? { title: v.title.slice(0, 120) } : {}),
    ...(typeof v.forkedFrom === "string" && /^[\w-]+$/.test(v.forkedFrom) ? { forkedFrom: v.forkedFrom } : {}),
    turns: typeof v.turns === "number" && Number.isFinite(v.turns) && v.turns >= 0 ? Math.floor(v.turns) : 0,
    ...(typeof v.costUsd === "number" && Number.isFinite(v.costUsd) && v.costUsd >= 0 ? { costUsd: v.costUsd } : {}),
    ...(asTokensUsed(v.used) ? { used: asTokensUsed(v.used)! } : {}),
    ...(typeof v.note === "string" ? { note: v.note } : {}),
    ...(typeof v.seal === "string" ? { seal: v.seal } : {}),
  };
}

async function rebuiltMeta(dir: string, id: string, cwd: string): Promise<RidottoMeta | null> {
  const record = join(dir, "daybook.jsonl");
  const messages = await readMessages(record);
  if (messages.length === 0) return null;
  const first = messages.find((m) => m.role === "user" && !isOnlyNote(m.content));
  const createdAt = timeOfId(id);
  const updatedAt = await stat(record).then((info) => info.mtime.toISOString(), () => createdAt);
  return {
    id,
    cwd,
    createdAt,
    updatedAt,
    model: "",
    tier: DEFAULT_TIER,
    task: withoutNotes(first?.content ?? "").slice(0, 200),
    turns: messages.filter((m) => m.role === "assistant").length,
  };
}

/** An id begins with the moment it was made: 20261224-101755-29b0. */
function timeOfId(id: string): string {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(id);
  const at = m ? Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`) : NaN;
  return new Date(Number.isNaN(at) ? 0 : at).toISOString();
}

/**
 * A process killed in the middle of a line leaves the record without its
 * last line break. The next message would be written onto the end of the
 * torn one, and both would be lost.
 */
async function endLastLine(path: string): Promise<void> {
  try {
    const text = await readFile(path, "utf8");
    if (text.length > 0 && !text.endsWith("\n")) await appendFile(path, "\n", "utf8");
  } catch {
    // No record yet, or one that cannot be written: reading it still works.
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

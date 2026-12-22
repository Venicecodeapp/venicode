import { appendFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { weakensTier, type Message, type PrivacyTier } from "@venicode/venice";
import { APP_DIR, migrateProjectSessions } from "./appdir.js";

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

  private constructor(
    readonly id: string,
    readonly dir: string,
    private meta: RidottoMeta,
    readonly messages: Message[],
  ) {}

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
    return new Daybook(id, dir, meta, []);
  }

  /** Reopen a session, replaying its messages so the agent keeps its memory. */
  static async open(cwd: string, id: string): Promise<Daybook> {
    await migrateProjectSessions(cwd);
    const dir = join(cwd, ROOT, id);
    const meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8")) as RidottoMeta;
    const messages = await readMessages(join(dir, "daybook.jsonl"));
    await keepOutOfGit(cwd);
    return new Daybook(id, dir, meta, messages);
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

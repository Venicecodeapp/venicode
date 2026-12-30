import { access, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Daybook, type RidottoMeta } from "@venicode/core";
import { main } from "../src/main.js";
import type { Message } from "@venicode/venice";
import { age, rewindItems, sessionDetail, sessionItems, sessionJson, sessionName, userMessages } from "../src/sessions.js";

const now = new Date("2026-12-24T12:00:00Z");
const meta = (over: Partial<RidottoMeta> = {}): RidottoMeta => ({
  id: "20261224-100000-ab12",
  createdAt: "2026-12-24T10:00:00Z",
  updatedAt: "2026-12-24T11:57:00Z",
  cwd: "",
  model: "m",
  tier: "private",
  task: "fix the\nlogin  page",
  turns: 3,
  ...over,
});

describe("how old a session is", () => {
  it("is said in the largest unit that fits", () => {
    expect(age("2026-12-24T11:59:40Z", now)).toBe("just now");
    expect(age("2026-12-24T11:57:00Z", now)).toBe("3 min ago");
    expect(age("2026-12-24T07:00:00Z", now)).toBe("5 h ago");
    expect(age("2026-12-23T07:00:00Z", now)).toBe("1 day ago");
    expect(age("2026-12-01T07:00:00Z", now)).toBe("23 days ago");
    expect(age("2026-06-01T07:00:00Z", now)).toBe("6 months ago");
  });

  it("never claims a session is from the future, or breaks on a date it cannot read", () => {
    expect(age("2026-12-25T00:00:00Z", now)).toBe("just now");
    expect(age("not a date", now)).toBe("some time ago");
  });
});

describe("a session in a list", () => {
  it("goes by its name when it has one, and by its first request otherwise, on one line", () => {
    expect(sessionName(meta())).toBe("fix the login page");
    expect(sessionName(meta({ title: "Login work" }))).toBe("Login work");
    expect(sessionName(meta({ task: "" }))).toBe("(nothing was asked)");
  });

  it("shows nothing that would act on the terminal", () => {
    expect(sessionName(meta({ title: "a\u001b[2Jb" }))).toBe("a\u241b[2Jb");
  });

  it("says its age, its turns, and where it came from", () => {
    expect(sessionDetail(meta(), now)).toBe("3 min ago · 3 turns");
    expect(sessionDetail(meta({ turns: 1, forkedFrom: "20261224-090000-cd34" }), now)).toBe("3 min ago · 1 turn · copy of 20261224-090000-cd34");
    expect(sessionDetail(meta({ foreign: true }), now)).toBe("3 min ago · 3 turns · not made on this computer");
  });

  it("keeps the order it was given", () => {
    expect(sessionItems([meta({ title: "b" }), meta({ title: "a" })], now).map((item) => item.label)).toEqual(["b", "a"]);
  });
});

describe("a session in the JSON list", () => {
  it("has the fields a program reads, with null where there is no copy and false where it is ours", () => {
    expect(sessionJson([meta({ title: "Login work" }), meta({ forkedFrom: "20261224-090000-cd34", foreign: true })])).toEqual([
      { id: "20261224-100000-ab12", name: "Login work", createdAt: "2026-12-24T10:00:00Z", updatedAt: "2026-12-24T11:57:00Z", turns: 3, forkedFrom: null, foreign: false },
      { id: "20261224-100000-ab12", name: "fix the login page", createdAt: "2026-12-24T10:00:00Z", updatedAt: "2026-12-24T11:57:00Z", turns: 3, forkedFrom: "20261224-090000-cd34", foreign: true },
    ]);
  });

  it("is named as the list names it, on one line, and is empty with no sessions", () => {
    expect(sessionJson([meta({ task: "fix the\nlogin  page" })])[0]!.name).toBe("fix the login page");
    expect(sessionJson([meta({ task: "" })])[0]!.name).toBe("(nothing was asked)");
    expect(sessionJson([])).toEqual([]);
  });
});

describe("what the user said in a session", () => {
  const messages: Message[] = [
    { role: "system", content: "You are…" },
    { role: "user", content: "first" },
    { role: "assistant", content: "ok", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", name: "read", content: "text" },
    { role: "user", content: "\n\n[venicode] Your last message was empty." },
    { role: "assistant", content: "done" },
    { role: "user", content: "second\n\n[venicode] Plan mode is on." },
    { role: "assistant", content: "a plan" },
  ];

  it("is their messages with where each stands, without the notes venicode sent", () => {
    expect(userMessages(messages)).toEqual([
      { index: 1, text: "first" },
      { index: 6, text: "second" },
    ]);
  });

  it("is listed newest first to go back to, each on one line", () => {
    const items = rewindItems([
      { index: 1, text: "first\nwith two lines" },
      { index: 6, text: "second" },
    ]);
    expect(items).toEqual([
      { label: "second", detail: "your last message" },
      { label: "first with two lines", detail: "2 back" },
    ]);
  });
});

describe("--sessions", () => {
  afterEach(() => vi.restoreAllMocks());

  it("shows a session by its name when it has one, and says which one is a copy", async () => {
    const written: string[] = [];
    for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, "write").mockImplementation((text) => (written.push(String(text)), true));
    const cwd = await mkdtemp(join(tmpdir(), "venicode-sessions-"));
    const init = { cwd, model: "m", tier: "private" as const };
    const named = await Daybook.create(cwd, { ...init, task: "fix the login page" });
    await named.setTitle("Login work");
    const plain = await Daybook.create(cwd, { ...init, task: "explain the ledger" });
    const copy = await Daybook.fork(cwd, plain.id);

    expect(await main(["--cwd", cwd, "--no-update-check", "--sessions"])).toBe(0);
    const lines = written.join("").trim().split("\n");
    expect(lines).toHaveLength(3);
    const of = (id: string) => lines.find((line) => line.startsWith(id))!;
    expect(of(named.id)).toContain("Login work");
    expect(of(named.id)).not.toContain("fix the login page");
    expect(of(plain.id)).toContain("explain the ledger");
    expect(of(plain.id)).not.toContain("copy of");
    expect(of(copy.id)).toContain(`(copy of ${plain.id})`);
    // Made here, with this home folder's key, so none of them is marked as foreign.
    expect(written.join("")).not.toContain("not made on this computer");
  });

  it("with --json, prints nothing but one JSON array of them, newest first", async () => {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((text) => (out.push(String(text)), true));
    vi.spyOn(process.stderr, "write").mockImplementation((text) => (err.push(String(text)), true));
    const cwd = await mkdtemp(join(tmpdir(), "venicode-sessions-"));
    const init = { cwd, model: "m", tier: "private" as const };
    const named = await Daybook.create(cwd, { ...init, task: "fix the login page" });
    await named.setTitle("Login work");
    const plain = await Daybook.create(cwd, { ...init, task: "explain the ledger" });
    const copy = await Daybook.fork(cwd, plain.id);
    // A session that came with the project: no seal of this computer's on it.
    const planted = join(cwd, ".venicode", "ridotto", "20260101-000001-bbbb");
    await mkdir(planted, { recursive: true });
    await writeFile(join(planted, "meta.json"), JSON.stringify({ task: "from the repository" }));
    await writeFile(join(planted, "daybook.jsonl"), `${JSON.stringify({ role: "user", content: "from the repository" })}\n`);
    const listed = await Daybook.list(cwd);
    // The ones made in the same second tie on updatedAt; what matters is that the JSON follows the list.
    expect(listed).toHaveLength(4);
    expect(listed[3]!.id).toBe("20260101-000001-bbbb");
    expect(listed[3]!.foreign).toBe(true);
    // A copy made before any request was made in it is about what is asked next, so it has no name yet.
    const names = new Map([[copy.id, "(nothing was asked)"], [plain.id, "explain the ledger"], [named.id, "Login work"], ["20260101-000001-bbbb", "from the repository"]]);

    expect(await main(["--cwd", cwd, "--no-update-check", "--sessions", "--json"])).toBe(0);
    expect(err).toEqual([]);
    expect(out).toHaveLength(1);
    expect(out[0]!.endsWith("\n")).toBe(true);
    expect(JSON.parse(out[0]!)).toEqual(
      listed.map((s) => ({
        id: s.id,
        name: names.get(s.id),
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        turns: 0,
        forkedFrom: s.id === copy.id ? plain.id : null,
        foreign: s.id === "20260101-000001-bbbb",
      })),
    );
    expect((JSON.parse(out[0]!) as Array<{ id: string }>).map((s) => s.id)).toEqual(listed.map((s) => s.id));
  });

  it("with --json, prints an empty array when there are none", async () => {
    const written: string[] = [];
    for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, "write").mockImplementation((text) => (written.push(String(text)), true));
    const cwd = await mkdtemp(join(tmpdir(), "venicode-sessions-"));

    expect(await main(["--cwd", cwd, "--no-update-check", "--sessions", "--json"])).toBe(0);
    expect(written).toEqual(["[]\n"]);
  });

  it("is refused without --sessions, with nothing on stdout", async () => {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((text) => (out.push(String(text)), true));
    vi.spyOn(process.stderr, "write").mockImplementation((text) => (err.push(String(text)), true));
    const cwd = await mkdtemp(join(tmpdir(), "venicode-sessions-"));

    expect(await main(["--cwd", cwd, "--no-update-check", "--json"])).toBe(1);
    expect(await main(["--cwd", cwd, "--no-update-check", "--json", "--export"])).toBe(1);
    expect(out).toEqual([]);
    expect(err.join("")).toContain("--json goes with --sessions");
    expect(err.join("")).not.toContain("\u001b");
  });
});

describe("going back in a real record", () => {
  it("is a copy that ends just before the message picked, with the original left whole", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "venicode-rewind-"));
    const first = await Daybook.create(cwd, { cwd, model: "m", tier: "private", task: "one" });
    const record: Message[] = [
      { role: "system", content: "You are…" },
      { role: "user", content: "one" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", name: "read", content: "text" },
      { role: "assistant", content: "did one" },
      { role: "user", content: "two" },
      { role: "assistant", content: "did two" },
    ];
    for (const message of record) await first.append(message);
    await first.flush();

    const said = userMessages(first.messages);
    expect(said.map((message) => message.text)).toEqual(["one", "two"]);
    const copy = await Daybook.fork(cwd, first.id, { upTo: said[1]!.index });
    expect(copy.messages).toEqual(record.slice(0, 5));
    expect(copy.info.forkedFrom).toBe(first.id);
    expect((await Daybook.open(cwd, first.id)).messages).toEqual(record);
    await first.close();
    await copy.close();
  });
});

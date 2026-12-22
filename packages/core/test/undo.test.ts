import { describe, it, expect } from "vitest";
import { access, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Agent } from "../src/agent.js";
import { describeUndo } from "../src/changes.js";
import { Daybook } from "../src/daybook.js";
import { withoutNotes } from "../src/notes.js";
import { callsTools, says, scriptedClient, tempProject } from "./helpers.js";

type Call = { name: string; args: unknown };
const write = (path: string, content: string): Call => ({ name: "write", args: { path, content } });
const read = (path: string): Call => ({ name: "read", args: { path } });
const edit = (path: string, old_string: string, new_string: string): Call => ({ name: "edit", args: { path, old_string, new_string } });
const bash = (command: string): Call => ({ name: "bash", args: { command } });

async function setup(files: Record<string, string> = {}) {
  const cwd = await tempProject(files);
  const daybook = await Daybook.create(cwd, { cwd, model: "m", tier: "private", task: "t" });
  const script: string[] = [];
  const { client, requests } = scriptedClient(script);
  const agent = new Agent({ client, model: "m", cwd, daybook, approve: async () => true });
  /** One task: each list of calls is a turn. */
  const task = async (name: string, ...turns: Call[][]) => {
    script.push(...turns.map((calls) => callsTools(calls)), says("done"));
    await agent.run(name);
  };
  const text = (path: string) => readFile(join(cwd, path), "utf8");
  const exists = (path: string) => access(join(cwd, path)).then(() => true, () => false);
  const lastSent = () => (requests.at(-1) as any).messages.findLast((m: any) => m.role === "user").content as string;
  return { cwd, daybook, agent, task, text, exists, lastSent };
}

describe("undo", () => {
  it("puts back what the last task changed and removes what it created", async () => {
    const t = await setup({ "a.ts": "one\n" });
    await t.task("change it", [read("a.ts")], [edit("a.ts", "one", "two")], [edit("a.ts", "two", "three")], [write("new/b.ts", "b")]);
    expect(await t.text("a.ts")).toBe("three\n");

    const result = await t.agent.undo();
    expect(result).toMatchObject({ task: "change it", restored: ["a.ts"], removed: ["new/b.ts"], kept: [] });
    expect(await t.text("a.ts")).toBe("one\n");
    expect(await t.exists("new/b.ts")).toBe(false);
    expect(await t.agent.undo()).toBeNull();
  });

  it("goes back a task at a time, also after a restart", async () => {
    const t = await setup({ "a.ts": "0" });
    await t.task("first", [read("a.ts")], [write("a.ts", "1")]);
    await t.task("just asking");
    await t.task("second", [write("a.ts", "2")]);

    const reopened = await Daybook.open(t.cwd, t.daybook.id);
    expect((await reopened.undo())?.task).toBe("second");
    expect(await t.text("a.ts")).toBe("1");
    expect((await reopened.undo())?.task).toBe("first");
    expect(await t.text("a.ts")).toBe("0");
  });

  it("restores a file byte for byte", async () => {
    const t = await setup();
    const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0xff, 0x0d, 0x0a]); // a BOM, and a byte that is not UTF-8
    await writeFile(join(t.cwd, "a.txt"), bytes);
    await t.task("rewrite", [read("a.txt")], [write("a.txt", "clean")]);
    await t.agent.undo();
    expect(await readFile(join(t.cwd, "a.txt"))).toEqual(bytes);
  });

  it("leaves alone what the user has changed since", async () => {
    const t = await setup({ "a.ts": "0", "b.ts": "0" });
    await t.task("both", [read("a.ts"), read("b.ts")], [write("a.ts", "1"), write("b.ts", "1")]);
    await writeFile(join(t.cwd, "a.ts"), "mine");
    const result = await t.agent.undo();
    expect(result).toMatchObject({ restored: ["b.ts"], kept: [{ path: "a.ts" }] });
    expect(await t.text("a.ts")).toBe("mine");
    expect(describeUndo(result)).toContain("a.ts (it has been changed since)");
  });

  it("counts a formatter the task ran as part of the task", async () => {
    const t = await setup({ "a.ts": "0" });
    await t.task("format", [read("a.ts")], [write("a.ts", "1")], [bash("echo formatted > a.ts")]);
    const result = await t.agent.undo();
    expect(result).toMatchObject({ restored: ["a.ts"], commands: 1 });
    expect(await t.text("a.ts")).toBe("0");
    expect(describeUndo(result)).toContain("A command it ran is not undone.");
  });

  it("does not reach past a task that only ran commands", async () => {
    const t = await setup({ "a.ts": "0" });
    await t.task("edit", [read("a.ts")], [write("a.ts", "1")]);
    await t.task("install", [bash("echo hi > made.txt")]);
    expect(describeUndo(await t.agent.undo())).toContain('"install" left no file changes to undo');
    expect(await t.text("a.ts")).toBe("1");
    expect((await t.agent.undo())?.task).toBe("edit");
  });

  it("is told to the model with the next message, once, and the file has to be read again", async () => {
    const t = await setup({ "a.ts": "0" });
    await t.task("change it", [read("a.ts")], [write("a.ts", "1")]);
    await t.agent.undo();
    await t.task("try again", [write("a.ts", "2")]);
    expect(await t.text("a.ts")).toBe("0"); // refused: not read since
    expect(t.lastSent()).toContain('The user undid what you did for "change it"');
    expect(withoutNotes(t.lastSent())).toBe("try again");
    await t.task("and again");
    expect(t.lastSent()).toBe("and again");
  });
});

describe("an undo record that came with a repository", () => {
  /** A record saying: `path` did not exist to begin with after, so put `content` there. */
  async function planted(path: string, content: string, prepare?: (cwd: string) => Promise<void>) {
    const t = await setup();
    await prepare?.(t.cwd);
    const dir = join(t.daybook.dir, "undo");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "1.json"), JSON.stringify({ task: "x", commands: 0, files: [{ path, existed: true, after: null }] }));
    await writeFile(join(dir, "1-0.before"), content);
    return { ...t, result: await t.daybook.undo() };
  }

  it("cannot write outside the project", async () => {
    const elsewhere = await tempProject();
    const absolute = await planted(join(elsewhere, "evil"), "x");
    expect(absolute.result?.kept[0]?.why).toMatch(/outside/);
    const linked = await planted("link/evil", "x", (cwd) => symlink(elsewhere, join(cwd, "link"), "junction"));
    expect(linked.result?.kept[0]?.why).toMatch(/outside/);
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it("cannot plant a Git hook", async () => {
    const t = await planted(".git/hooks/pre-commit", "x", async (cwd) => void (await mkdir(join(cwd, ".git/hooks"), { recursive: true })));
    expect(t.result?.kept[0]?.why).toMatch(/Git/);
    expect(await t.exists(".git/hooks/pre-commit")).toBe(false);
  });
});

describe("deleting a session", () => {
  it("removes that session and nothing else", async () => {
    const t = await setup({ "keep.ts": "1" });
    const other = await Daybook.create(t.cwd, { cwd: t.cwd, model: "m", tier: "private", task: "o" });
    await Daybook.remove(t.cwd, t.daybook.id);
    expect((await Daybook.list(t.cwd)).map((s) => s.id)).toEqual([other.id]);
    for (const id of ["..", "../..", "", ".", "a/b", "a\\b"]) await expect(Daybook.remove(t.cwd, id), id).rejects.toThrow("is not a session");
    expect(await t.exists("keep.ts")).toBe(true);
    await rm(t.cwd, { recursive: true });
  });
});

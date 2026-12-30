import { describe, it, expect } from "vitest";
import { access, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Agent } from "../src/agent.js";
import { describePutBack, describeUndo } from "../src/changes.js";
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

  it("keeps an edit the user made, even when the agent ran a command after it", async () => {
    const t = await setup({ "app.js": "const greeting = 'helo';\n" });
    await t.task("fix the typo", [read("app.js")], [edit("app.js", "helo", "hello")]);
    // The user adds a line of their own, and then the agent runs the tests.
    await writeFile(join(t.cwd, "app.js"), "const greeting = 'hello';\nconsole.log(greeting);\n");
    await t.task("run the tests", [bash("node -e 1")]);
    await t.task("fix it again", [read("app.js")], [edit("app.js", "hello", "hi")], [bash("node -e 1")]);
    expect((await t.agent.undo())?.restored).toEqual(["app.js"]);
    expect(await t.text("app.js")).toBe("const greeting = 'hello';\nconsole.log(greeting);\n");

    // Same again, but the user's edit comes between the agent's edit and its command.
    const u = await setup({ "app.js": "const greeting = 'helo';\n" });
    const mine = "const greeting = 'hello';\nconsole.log(greeting); // mine\n";
    const userEdits = `node -e "require('fs').writeFileSync('user-was-here', '')"`;
    await u.task("fix the typo", [read("app.js")], [edit("app.js", "helo", "hello")]);
    await writeFile(join(u.cwd, "app.js"), mine);
    await u.task("check", [bash(userEdits)]);
    expect(await u.agent.undo()).toMatchObject({ restored: [], kept: [] }); // the command's task has no file of its own
    const undone = await u.agent.undo();
    expect(undone?.kept).toEqual([{ path: "app.js", why: "it has been changed since" }]);
    expect(await u.text("app.js")).toBe(mine);
  });

  it("still counts a formatter the task ran as part of the task", async () => {
    const t = await setup({ "a.js": "one\n" });
    const format = `node -e "const fs=require('fs');fs.writeFileSync('a.js', fs.readFileSync('a.js','utf8').toUpperCase())"`;
    await t.task("change and format", [read("a.js")], [edit("a.js", "one", "two")], [bash(format)]);
    expect(await t.text("a.js")).toBe("TWO\n");
    expect((await t.agent.undo())?.restored).toEqual(["a.js"]);
    expect(await t.text("a.js")).toBe("one\n");
  });

  it("passes by a file it cannot put back, and the earlier tasks stay reachable", async () => {
    const t = await setup({ "src/a.txt": "a1\n", "keep.txt": "v1\n", "b.txt": "b1\n" });
    await t.task("first", [read("keep.txt")], [write("keep.txt", "v2\n")]);
    const blockIt = `node -e "const fs=require('fs');fs.rmSync('src',{recursive:true});fs.writeFileSync('src','now a file')"`;
    await t.task("second", [read("src/a.txt"), read("b.txt")], [write("src/a.txt", "a2\n")], [write("b.txt", "b2\n")], [bash(blockIt)]);

    const second = await t.agent.undo();
    expect(second?.restored).toEqual(["b.txt"]);
    expect(second?.kept).toHaveLength(1);
    expect(second?.kept[0]).toMatchObject({ path: "src/a.txt" });
    expect(describeUndo(second)).toMatch(/left +src\/a\.txt \(it could not be put back: /);
    expect(await t.text("b.txt")).toBe("b1\n");

    expect((await t.agent.undo())?.restored).toEqual(["keep.txt"]);
    expect(await t.text("keep.txt")).toBe("v1\n");
    expect(await t.agent.undo()).toBeNull();
  });

  it("puts a file back after a command took its folder away", async () => {
    const t = await setup({ "src/a.txt": "a1\n" });
    const remove = `node -e "require('fs').rmSync('src',{recursive:true})"`;
    await t.task("edit and remove", [read("src/a.txt")], [write("src/a.txt", "a2\n")], [bash(remove)]);
    expect((await t.agent.undo())?.restored).toEqual(["src/a.txt"]);
    expect(await t.text("src/a.txt")).toBe("a1\n");
  });

  it("takes the folders it made away with the file, and no others", async () => {
    const t = await setup({ "docs/readme.md": "hi\n" });
    await mkdir(join(t.cwd, "empty"));
    await t.task("create", [write("new/deep/dir/a.ts", "a")], [write("new/deep/b.ts", "b")], [write("empty/c.ts", "c")], [write("docs/d.md", "d")]);
    expect((await t.agent.undo())?.removed).toEqual(["new/deep/dir/a.ts", "new/deep/b.ts", "empty/c.ts", "docs/d.md"]);
    expect(await t.exists("new")).toBe(false);
    expect(await t.exists("empty")).toBe(true); // it was there before the task
    expect(await t.exists("docs/readme.md")).toBe(true);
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

describe("going back to an earlier message, files too", () => {
  const three = async () => {
    const t = await setup({ "a.ts": "one\n", "b.ts": "b\n" });
    await t.task("first", [read("a.ts")], [edit("a.ts", "one", "two")]);
    await t.task("second", [edit("a.ts", "two", "three")], [write("new.ts", "n")]);
    await t.task("third", [edit("a.ts", "three", "four")], [bash("echo hi > made.txt")]);
    const place = (name: string) => t.daybook.messages.findIndex((m) => m.role === "user" && m.content?.startsWith(name));
    return { ...t, place };
  };

  it("names what was changed since, and puts it back over several tasks", async () => {
    const t = await three();
    expect(await t.daybook.changes.from(t.place("second"))).toEqual({ files: ["a.ts", "new.ts"], commands: 1 });
    const result = await t.daybook.undoFrom(t.place("second"));
    expect(result).toMatchObject({ task: "second", restored: ["a.ts"], removed: ["new.ts"], kept: [], commands: 1 });
    expect(await t.text("a.ts")).toBe("two\n");
    expect(await t.exists("new.ts")).toBe(false);
    // The first task is still there to be undone, and nothing is left from the second on.
    expect(await t.daybook.changes.count()).toBe(1);
    expect(await t.daybook.undoFrom(t.place("second"))).toBeNull();
    expect(await t.daybook.takeNote()).toContain('from "second" on');
  });

  it("leaves a file the user has changed since", async () => {
    const t = await three();
    await writeFile(join(t.cwd, "a.ts"), "mine\n");
    const result = await t.daybook.undoFrom(t.place("second"));
    expect(result!.kept).toEqual([{ path: "a.ts", why: "it has been changed since" }]);
    expect(await t.text("a.ts")).toBe("mine\n");
    expect(describePutBack(result)).toContain("left      a.ts");
  });

  it("gives a copy what it needs to undo the tasks that are in it", async () => {
    const t = await three();
    const copy = await Daybook.fork(t.cwd, t.daybook.id, { upTo: t.place("second") });
    await t.daybook.undoFrom(t.place("second"));
    expect(await copy.changes.count()).toBe(1);
    expect(await copy.undo()).toMatchObject({ task: "first", restored: ["a.ts"] });
    expect(await t.text("a.ts")).toBe("one\n");
  });
});

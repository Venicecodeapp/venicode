import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Charter, Daybook, loadMcpConfig, migrateUserDir, projectFile } from "../src/index.js";

const fresh = (tag: string) => mkdtemp(join(tmpdir(), `veniceapp-${tag}-`));
const exists = (p: string) => stat(p).then(() => true, () => false);

describe("the rename from bauta", () => {
  it("moves ~/.bauta to ~/.veniceapp once, keeping the user's charter", async () => {
    const home = await fresh("home");
    await mkdir(join(home, ".bauta"));
    await writeFile(join(home, ".bauta", "charter.json"), '{"rules":[]}');

    expect(await migrateUserDir(home)).toBe(true);
    expect(await readFile(join(home, ".veniceapp", "charter.json"), "utf8")).toBe('{"rules":[]}');
    expect(await exists(join(home, ".bauta"))).toBe(false);
    expect(await migrateUserDir(home)).toBe(false);
  });

  it("never overwrites an existing ~/.veniceapp", async () => {
    const home = await fresh("home");
    await mkdir(join(home, ".bauta"));
    await mkdir(join(home, ".veniceapp"));
    await writeFile(join(home, ".veniceapp", "trust.json"), "new");

    expect(await migrateUserDir(home)).toBe(false);
    expect(await readFile(join(home, ".veniceapp", "trust.json"), "utf8")).toBe("new");
    expect(await exists(join(home, ".bauta"))).toBe(true);
  });

  it("still applies a project's deny rules from an old .bauta/charter.json", async () => {
    const cwd = await fresh("proj");
    const home = await fresh("home");
    await mkdir(join(cwd, ".bauta"));
    await writeFile(
      join(cwd, ".bauta", "charter.json"),
      JSON.stringify({ rules: [{ tool: "bash", match: "rm *", decision: "deny" }] }),
    );

    const charter = await Charter.load(cwd, { home });
    expect(charter.decide("bash", "rm -rf build")).toBe("deny");
    // read in place: a project folder may be under version control
    expect(await exists(join(cwd, ".bauta", "charter.json"))).toBe(true);
  });

  it("prefers .veniceapp/ when a project has both", async () => {
    const cwd = await fresh("proj");
    await mkdir(join(cwd, ".bauta"));
    await mkdir(join(cwd, ".veniceapp"));
    await writeFile(join(cwd, ".bauta", "mcp.json"), JSON.stringify({ servers: { old: { command: "old" } } }));
    await writeFile(join(cwd, ".veniceapp", "mcp.json"), JSON.stringify({ servers: { now: { command: "now" } } }));

    expect(await projectFile(cwd, "mcp.json")).toBe(join(cwd, ".veniceapp", "mcp.json"));
    expect(Object.keys((await loadMcpConfig(cwd)).servers)).toEqual(["now"]);
  });

  it("moves old sessions into .veniceapp/ridotto and lists them", async () => {
    const cwd = await fresh("proj");
    const id = "20261201-120000-abcd";
    const dir = join(cwd, ".bauta", "ridotto", id);
    await mkdir(dir, { recursive: true });
    const meta = { id, createdAt: "2026-12-01T12:00:00Z", updatedAt: "2026-12-01T12:00:00Z", cwd, model: "m", tier: "private", task: "t", turns: 1 };
    await writeFile(join(dir, "meta.json"), JSON.stringify(meta));
    await writeFile(join(dir, "daybook.jsonl"), "");

    const listed = await Daybook.list(cwd);
    expect(listed.map((m) => m.id)).toEqual([id]);
    expect(await readdir(join(cwd, ".veniceapp", "ridotto"))).toEqual([id]);
    // nothing else was in .bauta, so it is gone
    expect(await exists(join(cwd, ".bauta"))).toBe(false);
  });
});

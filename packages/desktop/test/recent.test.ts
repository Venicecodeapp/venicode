import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { MOST_RECENT, isFolderPath, readRecent, recentFolders, withRecent, withoutRecent } from "../src/main/recent.js";
import { readSettings } from "../src/main/settings.js";

/** Whole paths on this system: C:\ on Windows, / elsewhere. */
const root = parse(tmpdir()).root;
const at = (name: string) => join(root, "projects", name);

describe("the folders used last", () => {
  it("puts the one in use at the top, once", () => {
    expect(withRecent([at("a"), at("b")], at("b"))).toEqual([at("b"), at("a")]);
    expect(withRecent([], at("a"))).toEqual([at("a")]);
  });

  it("remembers eight, and lets the oldest go", () => {
    let recent: string[] = [];
    for (let i = 0; i < 12; i++) recent = withRecent(recent, at(`p${i}`));
    expect(recent).toHaveLength(MOST_RECENT);
    expect(recent[0]).toBe(at("p11"));
    expect(recent.at(-1)).toBe(at("p4"));
  });

  it("takes only whole paths on one line", () => {
    expect(isFolderPath(at("a"))).toBe(true);
    for (const bad of ["", "relative/path", `${at("a")}\nb`, 5, null, ["x"], "x".repeat(5000)]) expect(isFolderPath(bad), String(bad)).toBe(false);
    expect(withRecent([at("a")], "")).toEqual([at("a")]);
    expect(withRecent([at("a")], "not/whole")).toEqual([at("a")]);
  });

  it("reads a stored list that was edited by hand", () => {
    const stored = [at("a"), 7, at("a"), "relative", null, ...Array.from({ length: 20 }, (_, i) => at(`n${i}`))];
    const recent = readRecent(stored);
    expect(recent).toHaveLength(MOST_RECENT);
    expect(recent.slice(0, 2)).toEqual([at("a"), at("n0")]);
    expect(readRecent("nope")).toEqual([]);
    expect(readSettings({ recentFolders: stored }).recentFolders).toEqual(recent);
    expect(readSettings({ recentFolders: { 0: at("a") } }).recentFolders).toEqual([]);
  });

  it("can drop one from the list", () => {
    expect(withoutRecent([at("a"), at("b")], at("a"))).toEqual([at("b")]);
    expect(withoutRecent([at("a")], { toString: () => at("a") })).toEqual([at("a")]);
  });

  it("says which of them are gone: deleted, or a file by now", async () => {
    const here = await mkdtemp(join(tmpdir(), "venicode-recent-"));
    const gone = await mkdtemp(join(tmpdir(), "venicode-recent-"));
    await rm(gone, { recursive: true });
    const file = join(here, "file.txt");
    await writeFile(file, "x");
    expect(await recentFolders([here, gone, file])).toEqual([
      { path: here, gone: false },
      { path: gone, gone: true },
      { path: file, gone: true },
    ]);
  });
});

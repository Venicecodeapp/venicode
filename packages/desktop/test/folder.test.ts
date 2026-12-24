import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { folderProblem, holdsHome } from "../src/main/folder.js";

describe("the project folder, before a task starts", () => {
  it("is fine when it is there", async () => {
    expect(await folderProblem(await mkdtemp(join(tmpdir(), "venicode-folder-")))).toBeNull();
  });

  it("is a problem once it has been deleted, and is not made again", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "venicode-folder-"));
    await rm(cwd, { recursive: true });
    expect(await folderProblem(cwd)).toBe(`The project folder ${cwd} is not there any more. Choose a folder again.`);
    await expect(import("node:fs/promises").then((fs) => fs.stat(cwd))).rejects.toThrow();
  });

  it("is a problem when a file has taken its place", async () => {
    const file = join(await mkdtemp(join(tmpdir(), "venicode-folder-")), "project");
    await writeFile(file, "");
    expect(await folderProblem(file)).toContain("is not a folder");
  });
});

describe("a folder that holds the home folder", () => {
  it("is the home folder itself, or one above it", async () => {
    const home = await mkdtemp(join(tmpdir(), "venicode-home-"));
    expect(await holdsHome(home, home)).toBe(true);
    expect(await holdsHome(`${home}/`, home)).toBe(true);
    expect(await holdsHome(dirname(home), home)).toBe(true);
    // The root of the drive the home folder is on: on Windows "/" is the current drive's.
    expect(await holdsHome(parse(home).root, home)).toBe(true);
  });

  it("is not a project inside it, a folder beside it, or no folder at all", async () => {
    const home = await mkdtemp(join(tmpdir(), "venicode-home-"));
    await mkdir(join(home, "code", "app"), { recursive: true });
    expect(await holdsHome(join(home, "code", "app"), home)).toBe(false);
    expect(await holdsHome(`${home}-other`, home)).toBe(false);
    expect(await holdsHome("", home)).toBe(false);
  });
});

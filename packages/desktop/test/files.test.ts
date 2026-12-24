import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Charter } from "@venicode/core";
import { listFiles, matchFiles } from "../src/main/files.js";

async function project(files: string[]): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "venicode-files-"));
  for (const file of files) {
    const path = join(cwd, ...file.split("/"));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "x");
  }
  return cwd;
}

describe("the project's files, for names after an @", () => {
  it("lists them from the folder down, with forward slashes, level by level", async () => {
    const cwd = await project(["src/deep/c.ts", "src/b.ts", "a.ts", "README.md"]);
    expect(await listFiles(cwd, () => false)).toEqual({ files: ["README.md", "a.ts", "src/b.ts", "src/deep/c.ts"], capped: false });
  });

  it("passes by other people's code and the records of git and venicode", async () => {
    const cwd = await project(["node_modules/x/index.js", ".git/config", ".venicode/ridotto/s/meta.json", "packages/a/node_modules/y/y.js", "packages/a/a.ts"]);
    expect((await listFiles(cwd, () => false)).files).toEqual(["packages/a/a.ts"]);
  });

  it("leaves out what the charter never lets the agent read", async () => {
    const cwd = await project([".env", ".env.local", "config/.env.production", "keys/id_rsa", "src/env.ts"]);
    const charter = await Charter.load(cwd);
    const { files } = await listFiles(cwd, (path) => charter.isDeniedAlways("read", path));
    expect(files).toContain("src/env.ts");
    expect(files.filter((file) => file.includes(".env"))).toEqual([]);
    expect(files).not.toContain("keys/id_rsa");
  });

  it("stops at the cap and says so", async () => {
    const cwd = await project(Array.from({ length: 30 }, (_, i) => `f${String(i).padStart(2, "0")}.txt`));
    const { files, capped } = await listFiles(cwd, () => false, 10);
    expect(files).toHaveLength(10);
    expect(capped).toBe(true);
    expect((await listFiles(cwd, () => false, 30)).capped).toBe(false);
  });

  it("does not follow a link out of the project", async (context) => {
    const outside = await project(["secret.txt"]);
    const cwd = await project(["a.ts"]);
    try {
      await symlink(outside, join(cwd, "linked"), "dir");
      await symlink(join(outside, "secret.txt"), join(cwd, "link.txt"), "file");
    } catch {
      // Windows without the right to make links: nothing to check.
      context.skip();
    }
    expect((await listFiles(cwd, () => false)).files).toEqual(["a.ts"]);
  });

  it("has nothing for a folder that is not there", async () => {
    expect(await listFiles(join(tmpdir(), "venicode-no-such-folder-here"), () => false)).toEqual({ files: [], capped: false });
  });
});

describe("which files fit what was typed", () => {
  const files = ["src/app.ts", "src/approval.ts", "test/app.test.ts", "docs/mapping.md", "apps/web/index.ts", "README.md"];

  it("puts a name that starts with it first, then a name that holds it, then a path", () => {
    expect(matchFiles(files, "app")).toEqual(["src/app.ts", "src/approval.ts", "test/app.test.ts", "docs/mapping.md", "apps/web/index.ts"]);
  });

  it("does not mind capitals, and takes part of a path", () => {
    expect(matchFiles(files, "readme")).toEqual(["README.md"]);
    expect(matchFiles(files, "SRC/AP")).toEqual(["src/app.ts", "src/approval.ts"]);
    expect(matchFiles(files, "zzz")).toEqual([]);
  });

  it("offers the shortest paths when nothing is typed yet, and never more than the cap", () => {
    expect(matchFiles(files, "")[0]).toBe("README.md");
    expect(matchFiles(Array.from({ length: 500 }, (_, i) => `f${i}.ts`), "f")).toHaveLength(50);
  });
});

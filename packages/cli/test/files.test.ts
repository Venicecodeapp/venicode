import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { Charter } from "@venicode/core";
import { projectFiles } from "../src/files.js";

async function project(files: string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "venicode-files-"));
  for (const file of files) {
    const path = join(root, ...file.split("/"));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "x\n", "utf8");
  }
  return root;
}

const charter = new Charter();
const denied = (path: string): boolean => charter.isDeniedAlways("read", path);

const FILES = [
  "README.md",
  "src/app.ts",
  "src/deep/main.ts",
  ".env",
  "config/.env.production",
  "keys/server.pem",
  "node_modules/left-pad/index.js",
  ".cache/big.bin",
  ".venicode/ridotto/20261224-100000-ab12/daybook.jsonl",
  ".github/workflows/ci.yml",
  "ignored/out.log",
];

describe("the files of a project", () => {
  it("are listed with slashes, without node_modules, dot-folders or anything the charter never reads", async () => {
    const root = await project(FILES);
    expect(await projectFiles(root, denied)).toEqual(["README.md", "ignored/out.log", "src/app.ts", "src/deep/main.ts"]);
  });

  it("are the ones git knows or would add, where there is git: what .gitignore leaves out is left out", async () => {
    const root = await project([...FILES, ".gitignore"]);
    await writeFile(join(root, ".gitignore"), "ignored/\nnode_modules/\n.cache/\n", "utf8");
    execFileSync("git", ["init", "-q", "."], { cwd: root });
    const found = await projectFiles(root, denied);
    expect(found).toEqual([".github/workflows/ci.yml", ".gitignore", "README.md", "src/app.ts", "src/deep/main.ts"]);
  });

  it("never name a file the charter denies, even one that git tracks", async () => {
    const root = await project(FILES);
    execFileSync("git", ["init", "-q", "."], { cwd: root });
    execFileSync("git", ["add", "-f", ".env", "keys/server.pem", "config/.env.production"], { cwd: root });
    const found = await projectFiles(root, denied);
    expect(found).toContain("src/app.ts");
    for (const secret of [".env", "keys/server.pem", "config/.env.production"]) expect(found).not.toContain(secret);
    expect(found.some((name) => name.startsWith(".venicode/ridotto/") || name.startsWith("node_modules/"))).toBe(false);
  });

  it("is an empty list for a folder that is not there", async () => {
    expect(await projectFiles(join(tmpdir(), "venicode-no-such-folder-here"), denied)).toEqual([]);
  });
});

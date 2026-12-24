import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { buildSystemPrompt, readGitContext, readOverview, readPromissione } from "../src/prompt.js";
import { DEFAULT_TOOLS } from "../src/index.js";

async function repo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "venicode-prompt-"));
  await mkdir(join(root, ".git"), { recursive: true });
  for (const [path, body] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, body, "utf8");
  }
  return root;
}

describe("readPromissione", () => {
  it("reads AGENTS.md from the project root", async () => {
    const root = await repo({ "AGENTS.md": "Use tabs." });
    expect(await readPromissione(root)).toBe("Use tabs.");
  });

  it("falls back to CLAUDE.md and then VENICODE.md", async () => {
    expect(await readPromissione(await repo({ "CLAUDE.md": "From claude." }))).toBe("From claude.");
    expect(await readPromissione(await repo({ "VENICODE.md": "From venicode." }))).toBe("From venicode.");
  });

  it("does not read the same directory's rules twice", async () => {
    const root = await repo({ "AGENTS.md": "First.", "CLAUDE.md": "Second." });
    const text = await readPromissione(root);
    expect(text).toBe("First.");
    expect(text).not.toContain("Second.");
  });

  it("merges the hierarchy with the nearest directory last", async () => {
    const root = await repo({
      "AGENTS.md": "Root rule.",
      "packages/web/AGENTS.md": "Web rule.",
    });
    const text = (await readPromissione(join(root, "packages", "web"))) ?? "";

    expect(text).toContain("Root rule.");
    expect(text).toContain("Web rule.");
    // The nearer file speaks last, so it wins when the two disagree.
    expect(text.indexOf("Root rule.")).toBeLessThan(text.indexOf("Web rule."));
  });

  it("stops at the repository root instead of walking the whole disk", async () => {
    const outer = await mkdtemp(join(tmpdir(), "venicode-outer-"));
    await writeFile(join(outer, "AGENTS.md"), "Must not be read.", "utf8");
    const inner = join(outer, "project");
    await mkdir(join(inner, ".git"), { recursive: true });
    await writeFile(join(inner, "AGENTS.md"), "Project rule.", "utf8");

    const text = (await readPromissione(inner)) ?? "";
    expect(text).toContain("Project rule.");
    expect(text).not.toContain("Must not be read.");
  });

  it("returns null when the project says nothing", async () => {
    expect(await readPromissione(await repo({}))).toBeNull();
  });

  it("ignores a file that is only whitespace", async () => {
    expect(await readPromissione(await repo({ "AGENTS.md": "\n  \n" }))).toBeNull();
  });
});

describe("readGitContext", () => {
  it("reports the branch and whether the tree is dirty", async () => {
    const root = await mkdtemp(join(tmpdir(), "venicode-git-"));
    const run = (args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    run(["init", "-b", "work"]);
    run(["config", "user.email", "t@example.com"]);
    run(["config", "user.name", "Test"]);
    await writeFile(join(root, "a.txt"), "one", "utf8");
    run(["add", "."]);
    run(["commit", "-m", "first"]);

    expect(await readGitContext(root)).toEqual({ branch: "work", dirty: false });

    await writeFile(join(root, "a.txt"), "two", "utf8");
    expect(await readGitContext(root)).toEqual({ branch: "work", dirty: true });
  });

  it("returns null outside a repository", async () => {
    const plain = await mkdtemp(join(tmpdir(), "venicode-nogit-"));
    expect(await readGitContext(plain)).toBeNull();
  });
});

describe("buildSystemPrompt", () => {
  it("states the environment and the available tools", () => {
    const prompt = buildSystemPrompt({ cwd: "/work/app", tools: DEFAULT_TOOLS });
    expect(prompt).toContain("/work/app");
    expect(prompt).toContain("read, write, edit, notebook, bash, process, glob, grep");
  });

  it("includes the branch and flags uncommitted work", () => {
    const prompt = buildSystemPrompt({
      cwd: "/work/app",
      tools: DEFAULT_TOOLS,
      git: { branch: "main", dirty: true },
    });
    expect(prompt).toContain("main");
    expect(prompt).toContain("uncommitted changes");
  });

  it("gives project instructions precedence in so many words", () => {
    const prompt = buildSystemPrompt({
      cwd: "/work/app",
      tools: DEFAULT_TOOLS,
      promissione: "Never use semicolons.",
    });
    expect(prompt).toContain("Never use semicolons.");
    expect(prompt).toContain("take precedence");
  });
});

describe("readPromissione outside a repository and the home folder", () => {
  it("reads only the folder itself, not every parent up to /", async () => {
    // A tmp folder: no .git above it, and not inside the home directory.
    const outer = await mkdtemp(join(tmpdir(), "venicode-loose-"));
    await writeFile(join(outer, "AGENTS.md"), "Planted by someone else.", "utf8");
    const inner = join(outer, "work");
    await mkdir(inner);
    await writeFile(join(inner, "AGENTS.md"), "Own rule.", "utf8");

    const text = (await readPromissione(inner)) ?? "";
    expect(text).toContain("Own rule.");
    expect(text).not.toContain("Planted");
  });
});

describe("readOverview", () => {
  it("names what is in the folder and the scripts, and nothing hidden", async () => {
    const root = await repo({
      "src/a.ts": "", "node_modules/x/index.js": "", ".env.local": "KEY=1", "README.md": "",
      "package.json": JSON.stringify({ scripts: { test: "secret-command --token abc", build: "tsc" } }),
    });
    const overview = await readOverview(root);
    expect(overview).toEqual({ entries: ["README.md", "package.json", "src/"], scripts: ["test", "build"] });

    const prompt = buildSystemPrompt({ cwd: root, tools: DEFAULT_TOOLS, overview });
    expect(prompt).toContain("In the folder: README.md package.json src/");
    expect(prompt).toContain("Scripts in package.json: test, build");
    expect(prompt).not.toContain("token abc");
  });

  it("copes with an empty folder and a broken package.json", async () => {
    const root = await repo({ "package.json": "{ nope" });
    expect((await readOverview(root)).scripts).toEqual([]);
    expect(buildSystemPrompt({ cwd: root, tools: DEFAULT_TOOLS, overview: { entries: [], scripts: [] } })).not.toContain("In the folder");
  });
});

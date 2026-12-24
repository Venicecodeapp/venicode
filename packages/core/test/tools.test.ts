import { describe, it, expect } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readTool, writeTool, editTool, bashTool, globTool, grepTool, ToolRegistry } from "../src/index.js";
import { ToolError } from "../src/tools/types.js";
import { tempProject, ctxFor } from "./helpers.js";

describe("read", () => {
  it("returns numbered lines", async () => {
    const cwd = await tempProject({ "a.txt": "one\ntwo\nthree" });
    const out = await readTool.execute({ path: "a.txt" }, ctxFor(cwd));
    expect(out).toContain("1\tone");
    expect(out).toContain("3\tthree");
  });

  it("records the file as read, which is what unlocks edit", async () => {
    const cwd = await tempProject({ "a.txt": "x" });
    const ctx = ctxFor(cwd);
    await readTool.execute({ path: "a.txt" }, ctx);
    expect(ctx.readFiles.has(join(cwd, "a.txt"))).toBe(true);
  });

  it("supports offset and limit and reports what is left", async () => {
    const cwd = await tempProject({ "a.txt": Array.from({ length: 50 }, (_, i) => `line${i + 1}`).join("\n") });
    const out = await readTool.execute({ path: "a.txt", offset: 10, limit: 5 }, ctxFor(cwd));
    expect(out).toContain("10\tline10");
    expect(out).toContain("14\tline14");
    expect(out).not.toContain("line15\n");
    expect(out).toContain("more lines");
  });

  it("refuses binary files", async () => {
    const cwd = await tempProject();
    await writeFile(join(cwd, "bin"), Buffer.from([0x00, 0x01, 0x02, 0x00]));
    await expect(readTool.execute({ path: "bin" }, ctxFor(cwd))).rejects.toThrow(/binary/);
  });

  it("gives an actionable error for a missing file", async () => {
    const cwd = await tempProject();
    await expect(readTool.execute({ path: "nope.ts" }, ctxFor(cwd))).rejects.toThrow(ToolError);
  });

  it("reports an empty file rather than returning nothing", async () => {
    const cwd = await tempProject({ "empty.txt": "" });
    expect(await readTool.execute({ path: "empty.txt" }, ctxFor(cwd))).toContain("empty");
  });
});

describe("write", () => {
  it("creates a new file, including missing directories", async () => {
    const cwd = await tempProject();
    const out = await writeTool.execute({ path: "deep/nested/new.ts", content: "export const x = 1;\n" }, ctxFor(cwd));
    expect(out).toContain("Created");
    expect(await readFile(join(cwd, "deep/nested/new.ts"), "utf8")).toBe("export const x = 1;\n");
  });

  it("refuses to overwrite a file that was never read", async () => {
    const cwd = await tempProject({ "a.ts": "important work" });
    await expect(
      writeTool.execute({ path: "a.ts", content: "clobbered" }, ctxFor(cwd)),
    ).rejects.toThrow(/has not been read/);
    expect(await readFile(join(cwd, "a.ts"), "utf8")).toBe("important work");
  });

  it("overwrites once the file has been read", async () => {
    const cwd = await tempProject({ "a.ts": "old" });
    const ctx = ctxFor(cwd);
    await readTool.execute({ path: "a.ts" }, ctx);
    await writeTool.execute({ path: "a.ts", content: "new" }, ctx);
    expect(await readFile(join(cwd, "a.ts"), "utf8")).toBe("new");
  });
});

describe("edit", () => {
  it("replaces a unique string", async () => {
    const cwd = await tempProject({ "a.ts": "const a = 1;\nconst b = 2;\n" });
    const ctx = ctxFor(cwd);
    await readTool.execute({ path: "a.ts" }, ctx);
    await editTool.execute({ path: "a.ts", old_string: "const b = 2;", new_string: "const b = 3;" }, ctx);
    expect(await readFile(join(cwd, "a.ts"), "utf8")).toContain("const b = 3;");
  });

  it("refuses to edit a file it has not read", async () => {
    const cwd = await tempProject({ "a.ts": "x" });
    await expect(
      editTool.execute({ path: "a.ts", old_string: "x", new_string: "y" }, ctxFor(cwd)),
    ).rejects.toThrow(/has not been read/);
  });

  it("refuses an ambiguous match and says how many it found", async () => {
    const cwd = await tempProject({ "a.ts": "foo\nfoo\nfoo\n" });
    const ctx = ctxFor(cwd);
    await readTool.execute({ path: "a.ts" }, ctx);
    await expect(
      editTool.execute({ path: "a.ts", old_string: "foo", new_string: "bar" }, ctx),
    ).rejects.toThrow(/appears 3 times/);
  });

  it("replaces every occurrence when asked", async () => {
    const cwd = await tempProject({ "a.ts": "foo\nfoo\n" });
    const ctx = ctxFor(cwd);
    await readTool.execute({ path: "a.ts" }, ctx);
    await editTool.execute({ path: "a.ts", old_string: "foo", new_string: "bar", replace_all: true }, ctx);
    expect(await readFile(join(cwd, "a.ts"), "utf8")).toBe("bar\nbar\n");
  });

  it("tells the model to re-read when the string is not found", async () => {
    const cwd = await tempProject({ "a.ts": "actual" });
    const ctx = ctxFor(cwd);
    await readTool.execute({ path: "a.ts" }, ctx);
    await expect(
      editTool.execute({ path: "a.ts", old_string: "imagined", new_string: "y" }, ctx),
    ).rejects.toThrow(/not found/);
  });

  it("rejects a no-op edit", async () => {
    const cwd = await tempProject({ "a.ts": "x" });
    const ctx = ctxFor(cwd);
    await readTool.execute({ path: "a.ts" }, ctx);
    await expect(
      editTool.execute({ path: "a.ts", old_string: "x", new_string: "x" }, ctx),
    ).rejects.toThrow(/identical/);
  });
});

describe("bash", () => {
  it("returns combined output", async () => {
    const cwd = await tempProject();
    const out = await bashTool.execute({ command: "echo hello; echo oops >&2" }, ctxFor(cwd));
    expect(out).toContain("hello");
    expect(out).toContain("oops");
  });

  it("reports a non-zero exit code instead of throwing", async () => {
    const cwd = await tempProject();
    const out = await bashTool.execute({ command: "exit 3" }, ctxFor(cwd));
    expect(out).toContain("exit code 3");
  });

  it("runs in the session working directory", async () => {
    const cwd = await tempProject({ "marker.txt": "" });
    expect(await bashTool.execute({ command: "ls" }, ctxFor(cwd))).toContain("marker.txt");
  });

  it("stops a command that runs too long", async () => {
    const cwd = await tempProject();
    const out = await bashTool.execute({ command: "sleep 5", timeout: 1000 }, ctxFor(cwd));
    expect(out).toContain("timed out");
  });
});

describe("glob", () => {
  it("matches by pattern and skips node_modules", async () => {
    const cwd = await tempProject({
      "src/a.ts": "", "src/b.ts": "", "src/c.js": "",
      "node_modules/pkg/index.ts": "",
    });
    const out = await globTool.execute({ pattern: "**/*.ts" }, ctxFor(cwd));
    expect(out).toContain("src/a.ts");
    expect(out).toContain("src/b.ts");
    expect(out).not.toContain("c.js");
    expect(out).not.toContain("node_modules");
  });

  it("says so clearly when nothing matches", async () => {
    const cwd = await tempProject({ "a.ts": "" });
    expect(await globTool.execute({ pattern: "**/*.rs" }, ctxFor(cwd))).toContain("No files match");
  });
});

describe("grep", () => {
  it("returns file, line number and the matching line", async () => {
    const cwd = await tempProject({ "src/a.ts": "const x = 1;\n// TODO: fix\n" });
    const out = await grepTool.execute({ pattern: "TODO" }, ctxFor(cwd));
    expect(out).toContain("src/a.ts:2");
    expect(out).toContain("TODO: fix");
  });

  it("narrows by glob", async () => {
    const cwd = await tempProject({ "a.ts": "needle", "b.md": "needle" });
    const out = await grepTool.execute({ pattern: "needle", glob: "**/*.ts" }, ctxFor(cwd));
    expect(out).toContain("a.ts");
    expect(out).not.toContain("b.md");
  });

  it("can list only the files that match", async () => {
    const cwd = await tempProject({ "a.ts": "needle\nneedle\n" });
    const out = await grepTool.execute({ pattern: "needle", files_only: true }, ctxFor(cwd));
    expect(out.trim()).toBe("a.ts");
  });

  it("reports an invalid regular expression", async () => {
    const cwd = await tempProject();
    await expect(grepTool.execute({ pattern: "([", path: "." }, ctxFor(cwd))).rejects.toThrow(/Invalid regular/);
  });

  it("stops a pattern that would never finish, and says how to fix it", async () => {
    const cwd = await tempProject({ "a.txt": `${"a".repeat(40)}!\n`, "b.txt": "plain\n" });
    const started = Date.now();
    const failed = await grepTool.execute({ pattern: "(a+)+$" }, ctxFor(cwd)).then(
      () => null,
      (err: unknown) => err as Error & { hint?: string },
    );
    expect(failed?.message).toMatch(/took more than 5 seconds/);
    expect(JSON.stringify(failed)).toContain("repeat inside a repeat");
    expect(Date.now() - started).toBeLessThan(9_000);
  }, 15_000);

  it("finds the same lines as before, in order, with the limits kept", async () => {
    const many = Array.from({ length: 300 }, (_, i) => `line ${i} needle`).join("\n");
    const cwd = await tempProject({ "a.txt": "Needle one\nnothing\nneedle two\n", "b.txt": many });
    const some = await grepTool.execute({ pattern: "needle", path: "a.txt" }, ctxFor(cwd));
    expect(some).toContain("a.txt:3: needle two");
    expect(some).not.toContain("Needle one");
    const anyCase = await grepTool.execute({ pattern: "needle", path: "a.txt", ignore_case: true }, ctxFor(cwd));
    expect(anyCase).toContain("a.txt:1: Needle one");
    const capped = await grepTool.execute({ pattern: "needle" }, ctxFor(cwd));
    expect(capped.split("\n").filter((line) => /^[ab]\.txt:\d+:/.test(line))).toHaveLength(200);
  });
});

describe("registry", () => {
  it("exposes every tool as JSON Schema definitions", () => {
    const defs = new ToolRegistry().definitions();
    expect(defs.map((d) => d.function.name).sort()).toEqual(
      ["bash", "edit", "explore", "fetch", "glob", "grep", "notebook", "process", "read", "search", "todo", "write"],
    );
    const read = defs.find((d) => d.function.name === "read")!;
    expect(read.function.parameters).toHaveProperty("properties.path");
  });
});

describe("edit writes the replacement exactly as given", () => {
  it("does not expand $& or $1 the way String.replace does", async () => {
    const cwd = await tempProject({ "price.ts": "const price = 0;\n" });
    const ctx = ctxFor(cwd);
    await readTool.execute({ path: "price.ts" }, ctx);
    const next = "const price = `$${amount}`; // $& $1 $$ $'";
    await editTool.execute({ path: "price.ts", old_string: "const price = 0;", new_string: next }, ctx);
    expect(await readFile(join(cwd, "price.ts"), "utf8")).toBe(`${next}\n`);
  });
});

describe("read on a file too big to load whole", () => {
  it("still serves the slice the error message promised", async () => {
    const lines = Array.from({ length: 300_000 }, (_, i) => `line ${i + 1} ${"x".repeat(12)}`);
    const cwd = await tempProject({ "big.log": lines.join("\n") });
    const ctx = ctxFor(cwd);

    await expect(readTool.execute({ path: "big.log" }, ctx)).rejects.toThrow(/too large/);
    const out = await readTool.execute({ path: "big.log", offset: 250_000, limit: 3 }, ctx);
    expect(out).toContain("250000\tline 250000");
    expect(out).toContain("250002\tline 250002");
    expect(out).not.toContain("line 250003 ");
    expect(out).toContain("Use offset 250003");
  });
});

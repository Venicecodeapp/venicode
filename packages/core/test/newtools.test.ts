import { describe, it, expect, afterEach } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bashTool, buildPreview, editTool, formatPreview, McpHub, notebookTool, processTool, readTool, stopBackground, Charter } from "../src/index.js";
import { tempProject, ctxFor } from "./helpers.js";

describe("several edits in one call", () => {
  it("are made in order, each on what the one before left", async () => {
    const cwd = await tempProject({ "a.ts": "const a = 1;\nconst b = 2;\nconst c = 3;\n" });
    const ctx = ctxFor(cwd);
    await readTool.execute({ path: "a.ts" }, ctx);
    const out = await editTool.execute(
      { path: "a.ts", edits: [{ old_string: "a = 1", new_string: "a = 10" }, { old_string: "a = 10;\nconst b", new_string: "a = 10;\nlet b" }, { old_string: "const", new_string: "var", replace_all: true }] },
      ctx,
    );
    expect(await readFile(join(cwd, "a.ts"), "utf8")).toBe("var a = 10;\nlet b = 2;\nvar c = 3;\n");
    expect(out).toContain("Made 3 edits to a.ts");
  });

  it("are all left out when one does not fit, and the reply says which", async () => {
    const cwd = await tempProject({ "a.ts": "const a = 1;\nconst b = 2;\n" });
    const ctx = ctxFor(cwd);
    await readTool.execute({ path: "a.ts" }, ctx);
    const call = editTool.execute({ path: "a.ts", edits: [{ old_string: "a = 1", new_string: "a = 10" }, { old_string: "nowhere", new_string: "x" }] }, ctx);
    await expect(call).rejects.toThrow(/edit 2 of 2: old_string not found in a\.ts\. None of the edits were made\./);
    expect(await readFile(join(cwd, "a.ts"), "utf8")).toBe("const a = 1;\nconst b = 2;\n");
    await expect(editTool.execute({ path: "a.ts" }, ctx)).rejects.toThrow(/Nothing to change/);
  });

  it("are shown as one diff before they are approved", async () => {
    const cwd = await tempProject({ "a.ts": "const a = 1;\nconst b = 2;\n" });
    const preview = await buildPreview("edit", { path: "a.ts", edits: [{ old_string: "a = 1", new_string: "a = 10" }, { old_string: "b = 2", new_string: "b = 20" }] }, cwd);
    expect(preview.title).toBe("edit a.ts (2 changes)");
    expect(preview.stats).toEqual({ added: 2, removed: 2 });
    const none = await buildPreview("edit", { path: "a.ts", edits: [{ old_string: "zzz", new_string: "y" }] }, cwd);
    expect(none.body).toContain("no change: old_string not found");
  });
});

describe("a command in the background", () => {
  afterEach(() => stopBackground());
  const node = JSON.stringify(process.execPath);

  it("returns at once, and its output is read and it is stopped later", async () => {
    const cwd = await tempProject({ "serve.js": "console.log('listening on 4000'); setInterval(() => console.log('tick'), 100);\n" });
    const ctx = ctxFor(cwd);
    const started = await bashTool.execute({ command: `${node} serve.js`, background: true }, ctx);
    expect(started).toMatch(/^Started in the background as (bg\d+): running/);
    const id = /bg\d+/.exec(started)![0];

    const more = await processTool.execute({ action: "output", id, wait: 1500 }, ctx);
    expect(`${started}\n${more}`).toContain("listening on 4000");
    expect(more).toContain(`${id} running`);
    expect(await processTool.execute({ action: "list" }, ctx)).toContain("serve.js");

    expect(await processTool.execute({ action: "stop", id }, ctx)).toContain(`Stopped ${id}`);
    expect(await processTool.execute({ action: "output", id }, ctx)).toContain("ended after");
  }, 30_000);

  it("says so when it ended at once, and belongs to its own project", async () => {
    const cwd = await tempProject({ "fail.js": "console.error('no such port'); process.exit(3);\n" });
    const ctx = ctxFor(cwd);
    const started = await bashTool.execute({ command: `${node} fail.js`, background: true }, ctx);
    const id = /bg\d+/.exec(started)![0];
    const all = `${started}\n${await processTool.execute({ action: "output", id, wait: 3000 }, ctx)}`;
    expect(all).toContain("no such port");
    expect(all).toContain("exit code 3");

    const elsewhere = ctxFor(await tempProject());
    await expect(processTool.execute({ action: "stop", id }, elsewhere)).rejects.toThrow(/No background command/);
    expect(new Charter().decide("process", `stop ${id}`)).toBe("allow");
  }, 30_000);
});

const NOTEBOOK = JSON.stringify(
  {
    cells: [
      { cell_type: "markdown", metadata: {}, source: ["# Title\n", "text"] },
      { cell_type: "code", execution_count: 4, metadata: {}, outputs: [{ output_type: "stream", name: "stdout", text: ["42\n"] }, { output_type: "display_data", data: { "image/png": "AAAA".repeat(5000) } }], source: ["x = 41\n", "print(x + 1)"] },
    ],
    metadata: { kernelspec: { name: "python3" } },
    nbformat: 4,
    nbformat_minor: 5,
  },
  null,
  1,
);

describe("a notebook", () => {
  it("is read as its cells, without the pictures", async () => {
    const cwd = await tempProject({ "a.ipynb": NOTEBOOK });
    const out = await readTool.execute({ path: "a.ipynb" }, ctxFor(cwd));
    expect(out).toContain("--- cell 1 (markdown) ---\n# Title\ntext");
    expect(out).toContain("--- cell 2 (code) ---\nx = 41\nprint(x + 1)\n--- its output ---\n42\n[image/png]");
    expect(out).not.toContain("AAAAAAAA");
    expect(out.length).toBeLessThan(600);
  });

  it("is changed a cell at a time and stays a notebook", async () => {
    const cwd = await tempProject({ "a.ipynb": NOTEBOOK });
    const ctx = { ...ctxFor(cwd), seen: new Map<string, string>() };
    await expect(notebookTool.execute({ path: "a.ipynb", action: "delete", cell: 1 }, ctx)).rejects.toThrow(/has not been read/);
    await readTool.execute({ path: "a.ipynb" }, ctx);

    const preview = await buildPreview("notebook", { path: "a.ipynb", action: "replace", cell: 2, source: "x = 1\nprint(x)" }, cwd);
    expect(preview.title).toBe("replace cell 2 of a.ipynb");
    expect(formatPreview(preview)).toContain("-x = 41\n-print(x + 1)\n+x = 1\n+print(x)");

    expect(await notebookTool.execute({ path: "a.ipynb", action: "replace", cell: 2, source: "x = 1\nprint(x)" }, ctx)).toContain("old output was cleared");
    await notebookTool.execute({ path: "a.ipynb", action: "insert", cell: 1, source: "import os", kind: "code" }, ctx);
    await notebookTool.execute({ path: "a.ipynb", action: "delete", cell: 2 }, ctx);
    await expect(notebookTool.execute({ path: "a.ipynb", action: "replace", cell: 9, source: "" }, ctx)).rejects.toThrow(/no cell 9/);

    const text = await readFile(join(cwd, "a.ipynb"), "utf8");
    const saved = JSON.parse(text);
    expect(saved.cells).toEqual([
      { cell_type: "code", metadata: {}, source: ["import os"], execution_count: null, outputs: [] },
      { cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: ["x = 1\n", "print(x)"] },
    ]);
    expect(saved.metadata).toEqual({ kernelspec: { name: "python3" } });
    expect(text.startsWith('{\n "cells"')).toBe(true);

    // Somebody else saved it in between: the numbers may have moved.
    await writeFile(join(cwd, "a.ipynb"), NOTEBOOK);
    await expect(notebookTool.execute({ path: "a.ipynb", action: "delete", cell: 1 }, ctx)).rejects.toThrow(/has changed since you read it/);
  });

  it("that is damaged is read as the text it is", async () => {
    const cwd = await tempProject({ "a.ipynb": "{ not json" });
    expect(await readTool.execute({ path: "a.ipynb" }, ctxFor(cwd))).toContain("1\t{ not json");
  });
});

describe("an MCP server that never answers", () => {
  it("is given up on when the user stops waiting, and is not left running", async () => {
    const cwd = await tempProject({ "hang.js": "require('fs').writeFileSync('pid', String(process.pid)); setInterval(() => {}, 1000);\n" });
    const stop = new AbortController();
    const began = Date.now();
    setTimeout(() => stop.abort(), 600);
    const hub = await McpHub.connect({ servers: { slow: { command: process.execPath, args: ["hang.js"] } } }, { cwd, timeoutMs: 20_000, signal: stop.signal });
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(hub.errors).toEqual([{ server: "slow", message: "stopped before it had started" }]);
    expect(hub.tools()).toEqual([]);

    // Gone by the time connect returns, not some time later.
    const pid = Number(await readFile(join(cwd, "pid"), "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  }, 30_000);

  it("is not left running when its time is up", async () => {
    const cwd = await tempProject({ "hang.js": "require('fs').writeFileSync('pid', String(process.pid)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);\n" });
    const hub = await McpHub.connect({ servers: { slow: { command: process.execPath, args: ["hang.js"] } } }, { cwd, timeoutMs: 1_500 });
    expect(hub.errors).toHaveLength(1);
    const pid = Number(await readFile(join(cwd, "pid"), "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  }, 30_000);
});

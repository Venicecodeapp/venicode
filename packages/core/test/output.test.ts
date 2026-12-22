import { describe, it, expect } from "vitest";
import { OutputWindow } from "../src/tools/output.js";
import { bashTool } from "../src/tools/bash.js";
import { ctxFor, tempProject } from "./helpers.js";

describe("long command output", () => {
  it("keeps the end, where a test run says what failed", async () => {
    const cwd = await tempProject({
      "run.js": "for (let i = 0; i < 9000; i++) console.log('ok ' + i); console.log('FAILED: adds tax'); process.exitCode = 1;",
    });
    const out = await bashTool.execute({ command: "node run.js" }, ctxFor(cwd));
    expect(out).toMatch(/^ok 0\n/);
    expect(out).toContain("characters left out here");
    expect(out).toMatch(/FAILED: adds tax\n\n\[exit code 1\]$/);
    expect(out.length).toBeLessThan(31_000);
  });

  it("leaves short output exactly as it was, whatever the chunks", () => {
    const w = new OutputWindow(4, 6);
    for (const c of "0123456789") w.push(c);
    expect(w.toString()).toBe("0123456789");
  });

  it("counts what it dropped", () => {
    const w = new OutputWindow(4, 6);
    w.push("abcd");
    for (let i = 0; i < 100; i++) w.push("0123456789");
    expect(w.toString()).toMatch(/^abcd\n\n… \[994 characters/);
    expect(w.toString().endsWith("456789")).toBe(true);
  });

  it("does not break a character that arrives in two chunks", async () => {
    const cwd = await tempProject({
      "run.js": "const b = Buffer.from('ğ'); process.stdout.write(b.subarray(0, 1)); setTimeout(() => process.stdout.write(b.subarray(1)), 60);",
    });
    expect(await bashTool.execute({ command: "node run.js" }, ctxFor(cwd))).toBe("ğ");
  });
});

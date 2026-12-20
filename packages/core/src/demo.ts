import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replayText, replayToolCalls } from "@veniceapp/venice";

/**
 * A throwaway project and a scripted model.
 *
 * It exists so veniceapp can be used — and demonstrated — before a Venice key
 * exists. Everything except the model is real: real files on disk, real tools,
 * the real charter, real approval prompts. One definition, shared by the CLI
 * and the desktop app, so the demo cannot drift between them.
 */
export async function createDemoProject(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "veniceapp-demo-"));
  await mkdir(join(cwd, "src"), { recursive: true });
  await writeFile(
    join(cwd, "src/sum.ts"),
    "export function sum(a: number, b: number): number {\n  return a - b;\n}\n",
  );
  await writeFile(
    join(cwd, "test.js"),
    [
      "const { test } = require('node:test');",
      "const assert = require('node:assert');",
      "const src = require('node:fs').readFileSync(__dirname + '/src/sum.ts', 'utf8');",
      "test('sum adds', () => { assert.match(src, /return a \\+ b;/); });",
    ].join("\n"),
  );
  return cwd;
}

export const DEMO_TASK = "sum() is subtracting instead of adding. Fix it and run the test.";

/** The scripted turns, in order: read, edit, verify, explain. */
export function demoScript(): string[] {
  return [
    replayToolCalls([{ name: "read", args: { path: "src/sum.ts" } }], "Let me look at the file.\n"),
    replayToolCalls([
      {
        name: "edit",
        args: { path: "src/sum.ts", old_string: "return a - b;", new_string: "return a + b;" },
      },
    ]),
    replayToolCalls([{ name: "bash", args: { command: "node --test test.js" } }]),
    replayText("Fixed: sum was subtracting. The test passes now."),
  ];
}

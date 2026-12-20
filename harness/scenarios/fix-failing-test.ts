import { replayText, replayToolCalls } from "@veniceapp/venice";
import { assert, assertIncludes, type Scenario } from "../types.ts";

/** The whole point of the product, in one task: read, edit, verify. */
export const fixFailingTest: Scenario = {
  name: "fix-failing-test",
  proves: "reads, edits and verifies a real fix across four turns",
  files: {
    "src/sum.ts": "export function sum(a: number, b: number): number {\n  return a - b;\n}\n",
    "test.js":
      "import { sum } from './src/sum.ts';\nimport assert from 'node:assert';\nassert.equal(sum(2, 2), 4);\n",
  },
  task: "The sum test fails. Find out why and fix it.",
  script: [
    replayToolCalls([{ name: "read", args: { path: "src/sum.ts" } }], "Let me look at the file.\n"),
    replayToolCalls([
      { name: "edit", args: { path: "src/sum.ts", old_string: "return a - b;", new_string: "return a + b;" } },
    ]),
    replayToolCalls([{ name: "bash", args: { command: "echo verified" } }]),
    replayText("sum was subtracting. It adds now and the check passes."),
  ],
  async check({ read, calls, result }) {
    const source = await read("src/sum.ts");
    assertIncludes(source, "return a + b;", "the file on disk");
    assert(!source.includes("a - b"), "the old implementation should be gone");

    assert(
      calls.map((c) => c.name).join(",") === "read,edit,bash",
      `expected read, edit then bash; got ${calls.map((c) => c.name).join(",")}`,
    );
    assert(calls.every((c) => c.ok), "every tool call should have succeeded");
    assert(result.reason === "stop", `expected a clean stop, got ${result.reason}`);
    assert(result.turns === 4, `expected four turns, got ${result.turns}`);
  },
};

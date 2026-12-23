import { replayText, replayToolCalls } from "@venicode/venice";
import { assert, assertIncludes, type Scenario } from "../types.ts";

/**
 * The most common way an agent is wrong: it edits, says "done", and never
 * ran it. Here the first fix breaks something else. Being asked to run the
 * test is what brings that out.
 */
export const checksItsWork: Scenario = {
  name: "checks-its-work",
  proves: "a change nobody ran is run before the task counts as done",
  checkWork: true,
  files: {
    "price.mjs": "export const total = (items) => items.reduce((sum, item) => sum + item.price, 0);\n",
    "price.test.mjs":
      'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { total } from "./price.mjs";\n' +
      'test("counts the quantity", () => assert.equal(total([{ price: 2, quantity: 3 }]), 6));\n' +
      'test("one, when there is no quantity", () => assert.equal(total([{ price: 2 }]), 2));\n',
  },
  task: "total() ignores the quantity of an item. Fix it.",
  script: [
    replayToolCalls([{ name: "read", args: { path: "price.mjs" } }]),
    replayToolCalls([{ name: "edit", args: { path: "price.mjs", old_string: "sum + item.price", new_string: "sum + item.price * item.quantity" } }]),
    replayText("Fixed: the quantity counts now."),
    // Only because it was asked:
    replayToolCalls([{ name: "bash", args: { command: "node --test" } }]),
    replayToolCalls([{ name: "edit", args: { path: "price.mjs", old_string: "item.quantity", new_string: "(item.quantity ?? 1)" } }]),
    replayToolCalls([{ name: "bash", args: { command: "node --test" } }]),
    replayText("An item without a quantity gave NaN. Both tests pass now."),
  ],
  async check({ read, calls, events, result }) {
    assertIncludes(await read("price.mjs"), "item.price * (item.quantity ?? 1)", "the file on disk");
    const runs = calls.filter((c) => c.name === "bash").map((c) => c.ok);
    assert(runs.length === 2, `expected two test runs, got ${runs.length}`);
    assert(events.filter((e) => e.type === "nudge").length === 1, "the check should be asked for once");
    assertIncludes(result.finalText, "Both tests pass", "the last answer");
  },
};

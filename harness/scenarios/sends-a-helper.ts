import { replayText, replayToolCalls } from "@venicode/venice";
import { assert, assertIncludes, type Scenario } from "../types.ts";

/**
 * A question whose answer lies across many files goes to a helper. The agent
 * gets the answer, still has to read what it changes, and the helper cannot
 * touch anything even though every approval here says yes.
 */
export const sendsAHelper: Scenario = {
  name: "sends-a-helper",
  proves: "a helper finds the place without changing anything, and the agent makes the fix",
  files: {
    "src/cart.mjs": 'import { rate } from "./tax.mjs";\nexport const gross = (net) => net + net * rate;\n',
    "src/tax.mjs": "export const rate = 0.18;\n",
    "src/menu.mjs": "export const items = [];\n",
  },
  task: "VAT is 20 percent now. Change it.",
  script: [
    replayToolCalls([{ name: "explore", args: { task: "Where is the VAT rate defined, and what uses it?" } }]),
    // The helper:
    replayToolCalls([{ name: "grep", args: { pattern: "rate" } }]),
    replayToolCalls([{ name: "write", args: { path: "src/tax.mjs", content: "ruined" } }]),
    replayText("src/tax.mjs:1 defines `rate = 0.18`. src/cart.mjs:2 uses it."),
    // The agent again:
    replayToolCalls([{ name: "read", args: { path: "src/tax.mjs" } }]),
    replayToolCalls([{ name: "edit", args: { path: "src/tax.mjs", old_string: "0.18", new_string: "0.20" } }]),
    replayText("The rate is 0.20 now."),
  ],
  async check({ read, calls, events, result }) {
    assert((await read("src/tax.mjs")) === "export const rate = 0.20;\n", "only the agent's own edit should be on disk");
    assert(calls.map((c) => c.name).join() === "explore,read,edit", `unexpected calls: ${calls.map((c) => c.name).join()}`);
    assert(events.some((e) => e.type === "helper" && e.name === "grep"), "what the helper looked at should be reported");
    const answer = result.messages.find((m) => m.role === "tool" && m.name === "explore");
    assertIncludes(answer?.content ?? "", "src/tax.mjs:1", "the helper's answer");
    assert(!result.messages.some((m) => m.content?.includes("no such tool")), "the helper's own steps should stay out of the conversation");
  },
};

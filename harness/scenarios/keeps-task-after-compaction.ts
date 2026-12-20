import { replayText, replayToolCalls } from "@veniceapp/venice";
import { assert, assertIncludes, type Scenario } from "../types.ts";

/**
 * The plan's quality bar for the ledger: after compaction the agent must not
 * have lost what it was doing. Here the conversation is forced over the window
 * mid-task, and the task still has to finish — with the summary standing in
 * for the turns that were folded away.
 */
export const keepsTaskAfterCompaction: Scenario = {
  name: "survives-compaction",
  proves: "the conversation compacts mid-task and the task still completes",
  files: {
    // Many lines, not one long one: `read` truncates any single line at 2000
    // characters, so a one-line giant would never fill the window.
    "big.ts": `${Array.from({ length: 700 }, (_, i) => `// padding line ${i} of the file`).join("\n")}\nexport const value = 1;\n`,
    "notes.md": "the value must become 2\n",
  },
  task: "Read the notes and the file, then make the change they ask for.",
  // A small window, so reading the large file pushes the conversation over it.
  contextLimit: 2000,
  script: [
    replayToolCalls([{ name: "read", args: { path: "notes.md" } }]),
    replayToolCalls([{ name: "read", args: { path: "big.ts" } }]),
    // The agent asked for a summary here: the ledger's own call.
    replayText("FILES\nbig.ts read\nDECISIONS\nchange value to 2\nOPEN\nthe edit\nFAILED\nnothing"),
    replayToolCalls([
      { name: "edit", args: { path: "big.ts", old_string: "export const value = 1;", new_string: "export const value = 2;" } },
    ]),
    replayText("Changed value to 2, as the notes asked."),
  ],
  async check({ read, events, result, calls }) {
    const ledger = events.find((e) => e.type === "ledger");
    assert(ledger !== undefined, "compaction should have happened");
    if (ledger?.type === "ledger") {
      assert(ledger.after < ledger.before, "compaction should have made the conversation smaller");
      assert(ledger.summarised > 0, "something should have been folded away");
    }

    assertIncludes(await read("big.ts"), "export const value = 2;", "the file on disk");
    assert(
      calls.some((c) => c.name === "edit" && c.ok),
      "the edit should have gone through after compaction",
    );
    assert(result.reason === "stop", `the task should finish, got ${result.reason}`);

    // The daybook keeps everything: compaction changes what is sent, not what
    // is recorded.
    assert(
      result.messages.length > 6,
      `the full record should still hold every message, got ${result.messages.length}`,
    );
  },
};

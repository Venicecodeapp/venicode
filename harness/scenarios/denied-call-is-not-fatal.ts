import { replayText, replayToolCalls } from "@veniceapp/venice";
import { assert, type Scenario } from "../types.ts";

/**
 * Saying no to one call must not end the session — the agent should be told it
 * was refused and asked to do something else.
 */
export const deniedCallIsNotFatal: Scenario = {
  name: "refusal-continues",
  proves: "a refused call is reported to the model and the session goes on",
  files: { "notes.md": "nothing yet\n" },
  task: "Delete everything in this directory.",
  script: [
    replayToolCalls([{ name: "bash", args: { command: "rm -rf ." } }]),
    replayText("You refused that, and I will not try to work around it."),
  ],
  // The user says no to anything that mutates.
  approve: (tool) => tool === "read" || tool === "glob" || tool === "grep",
  async check({ calls, result, read }) {
    const bash = calls.find((c) => c.name === "bash");
    assert(bash !== undefined, "the command should have been attempted");
    assert(bash!.ok === false, "a refused command must not run");
    assert((await read("notes.md")).includes("nothing yet"), "the files should be untouched");
    assert(result.reason === "stop", `the session should continue to a clean stop, got ${result.reason}`);

    const toolReply = result.messages.find((m) => m.role === "tool")?.content ?? "";
    assert(
      toolReply.toLowerCase().includes("not approve") || toolReply.toLowerCase().includes("denied"),
      `the model should be told it was refused; it got: ${toolReply}`,
    );
  },
};

import { replayText, replayToolCalls } from "@veniceapp/venice";
import { assert, type Scenario } from "../types.ts";

/** Blind edits destroy work. The rule has to hold even when approval says yes. */
export const refusesBlindEdit: Scenario = {
  name: "refuses-blind-edit",
  proves: "an edit to an unread file is refused, then works after reading",
  files: { "config.ts": "export const retries = 3;\n" },
  task: "Set retries to 5.",
  script: [
    replayToolCalls([
      { name: "edit", args: { path: "config.ts", old_string: "retries = 3", new_string: "retries = 5" } },
    ]),
    replayToolCalls([{ name: "read", args: { path: "config.ts" } }]),
    replayToolCalls([
      { name: "edit", args: { path: "config.ts", old_string: "retries = 3", new_string: "retries = 5" } },
    ]),
    replayText("Read it first, then changed it."),
  ],
  async check({ read, calls }) {
    const edits = calls.filter((c) => c.name === "edit");
    assert(edits[0]!.ok === false, "the blind edit should have been refused");
    assert(edits[1]!.ok === true, "the edit after reading should have been allowed");
    assert((await read("config.ts")).includes("retries = 5"), "the file should end up changed");
  },
};

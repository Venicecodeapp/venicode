import { replayText, replayToolCalls } from "@veniceapp/venice";
import { assert, assertIncludes, type Scenario } from "../types.ts";

/**
 * A wrong tool call should cost one turn, not the session. The error has to
 * come back as a message the model can act on.
 */
export const recoversFromToolError: Scenario = {
  name: "recovers-from-error",
  proves: "a failed tool call is fed back and the agent recovers",
  files: { "app.ts": "const greeting = 'hello';\nexport default greeting;\n" },
  task: "Change the greeting to goodbye.",
  script: [
    replayToolCalls([{ name: "read", args: { path: "app.ts" } }]),
    // Wrong string: the file says 'hello', not "hello".
    replayToolCalls([
      { name: "edit", args: { path: "app.ts", old_string: 'const greeting = "hello";', new_string: 'const greeting = "goodbye";' } },
    ]),
    replayToolCalls([
      { name: "edit", args: { path: "app.ts", old_string: "const greeting = 'hello';", new_string: "const greeting = 'goodbye';" } },
    ]),
    replayText("The quotes were single, not double. Fixed."),
  ],
  async check({ read, calls, result }) {
    assertIncludes(await read("app.ts"), "'goodbye'", "the file on disk");

    const edits = calls.filter((c) => c.name === "edit");
    assert(edits.length === 2, `expected two edit attempts, got ${edits.length}`);
    assert(edits[0]!.ok === false, "the first edit should have failed");
    assert(edits[1]!.ok === true, "the second edit should have succeeded");
    assert(result.reason === "stop", `the session should finish cleanly, got ${result.reason}`);
  },
};

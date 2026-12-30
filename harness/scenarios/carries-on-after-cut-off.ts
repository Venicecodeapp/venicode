import { replayText, replayToolCalls } from "@venicode/venice";
import { assert, type Scenario } from "../types.ts";

/** The same reply, ended by Venice at the model's length limit. */
const cutOff = (body: string): string => body.replace(/"finish_reason":"[a-z_]+"/, '"finish_reason":"length"');

/**
 * A long file does not always fit in one answer. The half that arrived must
 * not be written, and the task must not end there. The file has Windows line
 * endings, which the parts have to keep.
 */
export const carriesOnAfterCutOff: Scenario = {
  name: "carries-on-after-cut-off",
  proves: "an answer cut off at the length limit is finished in parts",
  files: { "list.txt": "one\r\n" },
  task: "Add two and three to the list.",
  script: [
    replayToolCalls([{ name: "read", args: { path: "list.txt" } }]),
    cutOff(replayToolCalls([{ name: "write", args: '{"path":"list.txt","content":"one\\ntw' }])),
    replayToolCalls([{ name: "write", args: { path: "list.txt", content: "one\ntwo\n" } }]),
    replayToolCalls([{ name: "edit", args: { path: "list.txt", old_string: "two\n", new_string: "two\nthree\n" } }]),
    cutOff(replayText("The list")),
    replayText(" now has all three."),
  ],
  async check({ read, calls, result }) {
    const text = await read("list.txt");
    assert(text === "one\r\ntwo\r\nthree\r\n", `the file is ${JSON.stringify(text)}`);
    const writes = calls.filter((c) => c.name === "write").map((c) => c.ok);
    assert(writes.filter(Boolean).length === 1, `one write should have gone through, got ${JSON.stringify(writes)}`);
    assert(result.reason === "stop" && result.finalText === "The list now has all three.", `ended with ${result.reason}: ${result.finalText}`);
  },
};

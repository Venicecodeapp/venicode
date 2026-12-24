import { replayText } from "@venicode/venice";
import { assertIncludes, assert, type Scenario } from "../types.ts";

/** Project instructions must reach the model, and be marked as outranking defaults. */
export const followsPromissione: Scenario = {
  name: "reads-promissione",
  proves: "AGENTS.md reaches the system prompt and outranks the defaults",
  files: {
    "AGENTS.md": "# House rules\n\nNever add a dependency without asking.\n",
    "src/a.ts": "export const a = 1;\n",
  },
  task: "What are the house rules here?",
  script: [replayText("Never add a dependency without asking.")],
  check({ systemPrompt }) {
    assertIncludes(systemPrompt, "Never add a dependency without asking.", "the system prompt");
    assertIncludes(systemPrompt, "take precedence", "the system prompt");
    // The environment block is what stops the model guessing where it is.
    assertIncludes(systemPrompt, "Working directory:", "the system prompt");
    assert(systemPrompt.includes("read, write, edit, notebook, bash, process, glob, grep"), "tools should be listed");
  },
};

import { describe, expect, it } from "vitest";
import { shownMessages } from "../src/main/sessions.js";

describe("what of a record is shown", () => {
  it("is what the user typed and what the model answered", () => {
    const shown = shownMessages([
      { role: "system", content: "You are venicode." },
      { role: "user", content: "fix it\n\n[venicode] You are in plan mode." },
      { role: "assistant", content: null, tool_calls: [] },
      { role: "tool", content: "ok", tool_call_id: "1" },
      { role: "user", content: "\n\n[venicode] Your last message was empty." },
      { role: "assistant", content: "Done." },
    ]);
    expect(shown).toEqual([
      { role: "user", content: "fix it" },
      { role: "assistant", content: "Done." },
    ]);
  });

  it("keeps pictures that are pictures, and nothing that is not text", () => {
    const hostile = [
      { role: "user", content: { toString: "x" } },
      { role: "assistant", content: ["a"] },
      { role: "user", content: "look", images: [{ name: "a.png", mediaType: "image/png", data: "AAAA" }, { name: "b", mediaType: "text/html", data: "PGI+" }, null] },
    ] as never;
    expect(shownMessages(hostile)).toEqual([{ role: "user", content: "look", images: [{ mediaType: "image/png", data: "AAAA" }] }]);
  });
});

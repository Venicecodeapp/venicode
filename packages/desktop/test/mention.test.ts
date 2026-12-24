import { describe, expect, it } from "vitest";
import { mentionAt, step, takeMention } from "../src/renderer/mention.js";

describe("an @ in the message box", () => {
  it("starts a mention at the start of the text or after a space", () => {
    expect(mentionAt("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionAt("look at @src/ap", 15)).toEqual({ start: 8, query: "src/ap" });
    expect(mentionAt("line one\n@rea", 13)).toEqual({ start: 9, query: "rea" });
  });

  it("is not one inside a word, after a space, or far from the caret", () => {
    expect(mentionAt("mail me@example.com", 19)).toBeNull();
    expect(mentionAt("@app.ts and then", 16)).toBeNull();
    expect(mentionAt("no at sign", 5)).toBeNull();
    expect(mentionAt(`@${"a".repeat(200)}`, 201)).toBeNull();
  });

  it("goes by the caret, not by the end of the text", () => {
    expect(mentionAt("fix @ap in the router", 7)).toEqual({ start: 4, query: "ap" });
  });

  it("is finished as @path and one space, with the rest left as it was", () => {
    const text = "fix @ap in the router";
    const mention = mentionAt(text, 7)!;
    expect(takeMention(text, 7, mention, "src/app.ts")).toEqual({ text: "fix @src/app.ts in the router", caret: 16 });
    expect(takeMention("@re", 3, { start: 0, query: "re" }, "README.md")).toEqual({ text: "@README.md ", caret: 11 });
  });

  it("moves the mark round the list", () => {
    expect(step(0, 1, 3)).toBe(1);
    expect(step(2, 1, 3)).toBe(0);
    expect(step(0, -1, 3)).toBe(2);
    expect(step(0, 1, 0)).toBe(-1);
  });
});

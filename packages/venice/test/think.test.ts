import { describe, it, expect } from "vitest";
import { ThinkSplitter } from "../src/think.js";

/** Feed the pieces, end the stream, and say where everything went. */
function split(...pieces: string[]) {
  let thinking = "";
  let text = "";
  const splitter = new ThinkSplitter((f) => (thinking += f), (f) => (text += f));
  for (const piece of pieces) splitter.push(piece);
  splitter.end();
  return { thinking, text };
}

const whole = "<think>Read the file first.</think>\n\nI will read it.";
const parted = { thinking: "Read the file first.", text: "I will read it." };

describe("ThinkSplitter", () => {
  it("parts the thinking from the answer", () => {
    expect(split(whole)).toEqual(parted);
  });

  it("does so wherever the network cuts the text, tags included", () => {
    for (let at = 1; at < whole.length; at++) {
      expect(split(whole.slice(0, at), whole.slice(at)), `cut at ${at}`).toEqual(parted);
    }
    expect(split(...whole)).toEqual(parted);
  });

  it("passes fragments on as they come, without waiting for the end", () => {
    const seen: string[] = [];
    const splitter = new ThinkSplitter((f) => seen.push(`think:${f}`), (f) => seen.push(`text:${f}`));
    splitter.push("<think>one ");
    splitter.push("two</think>");
    splitter.push("three ");
    splitter.push("four");
    expect(seen).toEqual(["think:one ", "think:two", "text:three ", "text:four"]);
  });

  it("allows blank space before the tag", () => {
    expect(split("\n", " <think>hm</think>ok")).toEqual({ thinking: "hm", text: "ok" });
  });

  it("leaves an answer alone that does not open with the tag", () => {
    for (const answer of ["Use <think>…</think> for that.", "<thinking> is not the tag", "< think>no</think>", "  plain", "a"]) {
      expect(split(answer), answer).toEqual({ thinking: "", text: answer });
      expect(split(...answer), answer).toEqual({ thinking: "", text: answer });
    }
  });

  it("looks for the tag once only, at the top", () => {
    expect(split("<think>a</think>b<think>c</think>d")).toEqual({ thinking: "a", text: "b<think>c</think>d" });
  });

  it("keeps other tags that the model thought about", () => {
    expect(split("<think>is </b> closed? </", "thin", "g> no</think>yes")).toEqual({ thinking: "is </b> closed? </thing> no", text: "yes" });
  });

  it("treats everything as thinking when the tag is never closed", () => {
    expect(split("<think>cut off at the limit")).toEqual({ thinking: "cut off at the limit", text: "" });
  });

  it("gives back what it was holding when the stream ends early", () => {
    expect(split("<thi")).toEqual({ thinking: "", text: "<thi" });
    expect(split("\n\n")).toEqual({ thinking: "", text: "\n\n" });
    expect(split("<think>so far</thin")).toEqual({ thinking: "so far</thin", text: "" });
  });

  it("says nothing for an answer that is empty", () => {
    expect(split()).toEqual({ thinking: "", text: "" });
    expect(split("<think></think>")).toEqual({ thinking: "", text: "" });
  });
});

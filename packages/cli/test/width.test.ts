import { describe, expect, it } from "vitest";
import { clip, firstGrapheme, graphemes, hardWrap, lastGrapheme, width } from "../src/tui/width.js";

describe("how wide text is on a terminal", () => {
  it("counts columns, not units of the string", () => {
    expect(width("abc")).toBe(3);
    expect(width("\u4e2d\u6587")).toBe(4);
    expect(width("\u{1f600}")).toBe(2);
    expect(width("e\u0301")).toBe(1);
    expect(width("\u{1f468}\u200d\u{1f469}\u200d\u{1f467}")).toBe(2);
    expect(width("\u{1f1f9}\u{1f1f7}")).toBe(2);
    expect(width("\uff21")).toBe(2); // fullwidth A
    expect(width("\ud55c\uae00")).toBe(4); // Hangul
    expect(width("")).toBe(0);
  });

  it("splits into characters as a person counts them", () => {
    expect(graphemes("a\u{1f600}e\u0301")).toEqual(["a", "\u{1f600}", "e\u0301"]);
    expect(firstGrapheme("\u{1f600}b")).toBe("\u{1f600}");
    expect(lastGrapheme("a\u{1f600}")).toBe("\u{1f600}");
    expect(lastGrapheme("ae\u0301")).toBe("e\u0301");
    expect(firstGrapheme("\r\nx")).toBe("\r\n");
    expect(lastGrapheme("x\r\n")).toBe("\r\n");
    expect(firstGrapheme("")).toBe("");
  });

  it("cuts to a width between characters", () => {
    expect(clip("hello", 10)).toBe("hello");
    expect(clip("hello world", 6)).toBe("hello…");
    expect(width(clip("\u4e2d".repeat(20), 9))).toBeLessThanOrEqual(9);
    expect(clip("\u{1f600}".repeat(10), 6).isWellFormed()).toBe(true);
    expect(clip("\u{1f600}".repeat(10), 6)).toBe("\u{1f600}\u{1f600}…");
  });

  it("wraps hard, by width", () => {
    expect(hardWrap("abcdef", 4)).toEqual(["abcd", "ef"]);
    expect(hardWrap("", 4)).toEqual([""]);
    expect(hardWrap("\u4e2d".repeat(5), 4)).toEqual(["\u4e2d\u4e2d", "\u4e2d\u4e2d", "\u4e2d"]);
    // A wide character that does not fit goes to the next row whole.
    expect(hardWrap("a\u4e2d\u4e2d", 4)).toEqual(["a\u4e2d", "\u4e2d"]);
    for (const row of hardWrap("x\u{1f600}".repeat(50), 7)) expect(width(row)).toBeLessThanOrEqual(7);
  });
});

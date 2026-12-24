import { describe, expect, it } from "vitest";
import { pickerKey, pickerRows, pickerView, type PickerState } from "../src/tui/picker.js";
import { width } from "../src/tui/width.js";

const list = (count: number, index = 0): PickerState => ({
  title: "Pick",
  items: Array.from({ length: count }, (_, i) => ({ label: `item ${i}`, detail: `${i} min ago` })),
  index,
});

describe("the keys of a list", () => {
  it("moves with the arrows and stops at either end", () => {
    expect(pickerKey(list(3), { downArrow: true })).toEqual({ state: list(3, 1) });
    expect(pickerKey(list(3, 2), { downArrow: true })).toEqual({ state: list(3, 2) });
    expect(pickerKey(list(3), { upArrow: true })).toEqual({ state: list(3, 0) });
    expect(pickerKey(list(30, 3), { pageDown: true })).toEqual({ state: list(30, 8) });
    expect(pickerKey(list(30, 3), { end: true })).toEqual({ state: list(30, 29) });
    expect(pickerKey(list(30, 3), { home: true })).toEqual({ state: list(30, 0) });
  });

  it("picks on Enter and closes on Esc", () => {
    expect(pickerKey(list(3, 1), { return: true })).toEqual({ pick: 1 });
    expect(pickerKey(list(3, 1), { escape: true })).toEqual({ close: true });
  });

  it("picks nothing from an empty list", () => {
    expect(pickerKey(list(0), { return: true })).toEqual({ close: true });
  });

  it("does nothing on any other key", () => {
    expect(pickerKey(list(3, 1), {})).toEqual({ state: list(3, 1) });
  });
});

describe("a list on screen", () => {
  it("shows the items around the chosen one, and says how many are out of sight", () => {
    const view = pickerView(list(40, 20), 80, 30);
    expect(view.rows).toHaveLength(pickerRows(30));
    expect(view.rows.filter((row) => row.chosen).map((row) => row.label)).toEqual(["item 20"]);
    expect(view.above + view.rows.length + view.below).toBe(40);
  });

  it("is as tall as it says, so that the screen can be laid out around it", () => {
    const short = pickerView({ ...list(2), note: "a note" }, 80, 30);
    // A gap, the title, two items, the note and the keys.
    expect(short.height).toBe(6);
    const long = pickerView(list(40, 20), 80, 30);
    expect(long.height).toBe(1 + 1 + 1 + long.rows.length + 1 + 1);
    expect(pickerView(list(40, 20), 80, 10).height).toBeLessThan(10);
  });

  it("cuts a long name before it cuts what is said after it", () => {
    const state: PickerState = { title: "t", items: [{ label: "x".repeat(200), detail: "2 h ago · 3 turns" }], index: 0 };
    const [row] = pickerView(state, 40, 30).rows;
    expect(width(row!.label + row!.detail)).toBeLessThanOrEqual(38);
    expect(row!.detail).toBe("  2 h ago · 3 turns");
    expect(row!.label.endsWith("…")).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { copyMark, findSessions, sessionName } from "../src/renderer/sessionlist.js";

const list = [
  { id: "s1", task: "Fix the login redirect", title: "Login bug" },
  { id: "s2", task: "add a healthcheck endpoint" },
  { id: "s3", task: "Fix the login redirect", forkedFrom: "s1" },
  { id: "s4", task: "", forkedFrom: "gone" },
];

describe("the list of sessions", () => {
  it("calls a session by its name, else its first request, else its id", () => {
    expect(list.map(sessionName)).toEqual(["Login bug", "add a healthcheck endpoint", "Fix the login redirect", "s4"]);
    expect(sessionName({ id: "x", task: "t", title: "   " })).toBe("t");
  });

  it("is searched by name and by first request, every word, whatever the capitals", () => {
    expect(findSessions(list, "LOGIN").map((m) => m.id)).toEqual(["s1", "s3"]);
    expect(findSessions(list, "bug").map((m) => m.id)).toEqual(["s1"]);
    expect(findSessions(list, "redirect fix").map((m) => m.id)).toEqual(["s1", "s3"]);
    expect(findSessions(list, "health login")).toEqual([]);
    expect(findSessions(list, "  ")).toHaveLength(4);
  });

  it("marks a copy with what it is a copy of", () => {
    expect(copyMark(list[0]!, list)).toBeNull();
    expect(copyMark(list[2]!, list)).toBe("copy of “Login bug”");
    expect(copyMark(list[3]!, list)).toBe("copy of a session that is no longer here");
    const long = [{ id: "a", task: "x".repeat(100) }, { id: "b", task: "", forkedFrom: "a" }];
    expect(copyMark(long[1]!, long)!.length).toBeLessThan(55);
  });
});

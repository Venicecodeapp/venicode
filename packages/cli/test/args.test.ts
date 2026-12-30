import { describe, expect, it } from "vitest";
import { normaliseResume, parseCli, parseCompactAt } from "../src/args.js";

describe("parseCli", () => {
  it("accepts --no-update-check as documented", () => {
    expect(parseCli(["--no-update-check", "task"]).updateCheck).toBe(false);
    expect(parseCli(["task"]).updateCheck).toBe(true);
  });

  it("treats a bare --resume as the most recent session", () => {
    expect(parseCli(["--resume"]).resumeId).toBe("latest");
  });

  it("does not swallow the task as a session id", () => {
    const parsed = parseCli(["--resume", "fix the bug"]);
    expect(parsed.resumeId).toBe("latest");
    expect(parsed.positionals).toEqual(["fix the bug"]);
  });

  it("takes an id that looks like one", () => {
    const parsed = parseCli(["--resume", "20261220-025634-ab12", "carry on"]);
    expect(parsed.resumeId).toBe("20261220-025634-ab12");
    expect(parsed.positionals).toEqual(["carry on"]);
  });

  it("keeps flags that follow a bare --resume", () => {
    const parsed = parseCli(["--resume", "--yes"]);
    expect(parsed.resumeId).toBe("latest");
    expect(parsed.values.yes).toBe(true);
  });

  it("takes --json as a flag", () => {
    expect(parseCli(["--sessions", "--json"]).values.json).toBe(true);
    expect(parseCli(["--sessions"]).values.json).toBe(false);
  });

  it("is null when --resume is absent", () => {
    expect(parseCli(["task"]).resumeId).toBeNull();
  });

  it("leaves --resume=<id> alone", () => {
    expect(normaliseResume(["--resume=abc"])).toEqual(["--resume=abc"]);
  });

  it("takes a mistyped or shortened id as an id, so that it can be refused", () => {
    for (const id of ["20261220-025634-ab1", "20261220-0256", "20261220", "025634-ab12", "20261220-025634-ab12x", "99999999-999999-zzzz"]) {
      const parsed = parseCli(["--resume", id, "carry on"]);
      expect(parsed.resumeId).toBe(id);
      expect(parsed.positionals).toEqual(["carry on"]);
    }
  });

  it("still reads words after a bare --resume as the task", () => {
    for (const word of ["fix", "3 tests fail", "2fa", "12345", "v2-plan"]) {
      const parsed = parseCli(["--resume", word]);
      expect(parsed.resumeId).toBe("latest");
      expect(parsed.positionals).toEqual([word]);
    }
  });
});

describe("--compact-at", () => {
  it("takes a number of tokens, or the window alone", () => {
    expect(parseCompactAt("400000")).toBe(400000);
    expect(parseCompactAt("window")).toBe(Infinity);
    expect(parseCli(["--compact-at", "window", "task"]).values["compact-at"]).toBe("window");
  });

  it("refuses everything else", () => {
    for (const bad of ["", "0", "-5", "1.5", "200k", "abc", "1e6", "Infinity"]) expect(parseCompactAt(bad)).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import { normaliseResume, parseCli } from "../src/args.js";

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

  it("is null when --resume is absent", () => {
    expect(parseCli(["task"]).resumeId).toBeNull();
  });

  it("leaves --resume=<id> alone", () => {
    expect(normaliseResume(["--resume=abc"])).toEqual(["--resume=abc"]);
  });
});

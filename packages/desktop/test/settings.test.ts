import { describe, expect, it } from "vitest";
import { DEFAULTS, checkPatch, readSettings } from "../src/main/settings.js";

describe("the stored settings", () => {
  it("are read back as they were saved", () => {
    const saved = { cwd: "/work/app", model: "m", tier: "tee", effort: "high", maxCostUsd: 2.5, apiKeySealed: "c2VhbGVk" };
    expect(readSettings(saved)).toEqual(saved);
  });

  it("fall back value by value when the file holds something else", () => {
    // What a page could store before the patch was checked, and what the next start then choked on.
    const read = readSettings({ cwd: 5, model: { id: "m" }, tier: "wide-open", effort: ["high"], maxCostUsd: -1, apiKeySealed: 7, extra: "kept?" });
    expect(read).toEqual(DEFAULTS);
    expect(read).not.toHaveProperty("extra");
  });

  it("are the defaults when the file is not an object at all", () => {
    for (const stored of [null, 5, "x", []]) expect(readSettings(stored)).toEqual(DEFAULTS);
  });
});

describe("a change the window asks for", () => {
  it("is taken when every value is what its setting holds", () => {
    expect(checkPatch({ tier: "open", model: null, effort: "low", maxCostUsd: 3 })).toEqual({
      ok: true,
      patch: { tier: "open", model: null, effort: "low", maxCostUsd: 3 },
    });
  });

  it("cannot move the project folder or the stored key", () => {
    // The folder is chosen in the system's own dialog; the key goes through its own check.
    expect(checkPatch({ cwd: "/" })).toMatchObject({ ok: false, error: expect.stringContaining('"cwd"') });
    expect(checkPatch({ apiKeySealed: "eA==" }).ok).toBe(false);
    expect(checkPatch({ tier: "open", extra: 1 }).ok).toBe(false);
  });

  it("is refused for a value of the wrong kind", () => {
    expect(checkPatch({ tier: "wide-open" })).toEqual({ ok: false, error: 'Unknown privacy tier "wide-open".' });
    expect(checkPatch({ model: 5 }).ok).toBe(false);
    expect(checkPatch({ model: "a\nb" }).ok).toBe(false);
    expect(checkPatch({ effort: {} }).ok).toBe(false);
    expect(checkPatch({ maxCostUsd: 0 }).ok).toBe(false);
    for (const patch of [null, 5, "tier", [{ tier: "open" }]]) expect(checkPatch(patch).ok).toBe(false);
  });
});

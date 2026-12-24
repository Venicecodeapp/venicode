import { describe, expect, it } from "vitest";
import { DEFAULTS, checkPatch, readSettings } from "../src/main/settings.js";

describe("the stored settings", () => {
  it("are read back as they were saved", () => {
    const saved = { cwd: "/work/app", model: "m", tier: "tee", effort: "high", maxCostUsd: 2.5, compactAt: 120_000, recentFolders: [], apiKeySealed: "c2VhbGVk" };
    expect(readSettings(saved)).toEqual(saved);
    expect(readSettings({ ...saved, compactAt: "window" }).compactAt).toBe("window");
  });

  it("fold long sessions at 200,000 tokens unless a number that means something is stored", () => {
    expect(DEFAULTS.compactAt).toBe(200_000);
    // JSON has no Infinity: a file that held one reads back as null.
    for (const stored of [null, 0, -5, 1.5, 100, "200000", "Window", Number.POSITIVE_INFINITY, 1e12]) {
      expect(readSettings({ compactAt: stored }).compactAt, String(stored)).toBe(200_000);
    }
  });

  it("fall back value by value when the file holds something else", () => {
    // What a page could store before the patch was checked, and what the next start then choked on.
    const read = readSettings({ cwd: 5, model: { id: "m" }, tier: "wide-open", effort: ["high"], maxCostUsd: -1, compactAt: "soon", recentFolders: "/a", apiKeySealed: 7, extra: "kept?" });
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

  it("takes where long sessions are folded: a number of tokens, or the model's window", () => {
    expect(checkPatch({ compactAt: 150_000 })).toEqual({ ok: true, patch: { compactAt: 150_000 } });
    expect(checkPatch({ compactAt: "window" })).toEqual({ ok: true, patch: { compactAt: "window" } });
    for (const bad of [0, 500, 20_000.5, -1, "200000", null, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(checkPatch({ compactAt: bad }), String(bad)).toMatchObject({ ok: false, error: expect.stringContaining("20,000") });
    }
  });

  it("cannot move the project folder or the stored key", () => {
    // The folder is chosen in the system's own dialog; the key goes through its own check.
    expect(checkPatch({ cwd: "/" })).toMatchObject({ ok: false, error: expect.stringContaining('"cwd"') });
    expect(checkPatch({ apiKeySealed: "eA==" }).ok).toBe(false);
    // The list of folders is added to by choosing one, never by the page.
    expect(checkPatch({ recentFolders: ["/"] }).ok).toBe(false);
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

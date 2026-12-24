import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MANIFEST_URL,
  checkForUpdate,
  type UpdateCheckOptions,
  compareVersions,
  formatNotice,
  updateCheckDisabled,
} from "../src/update.js";

// The tests never touch the network: they point the check at a stand-in.
const MANIFEST = "https://venicode.example/latest.json";
const check = (opts: UpdateCheckOptions) => checkForUpdate({ manifestUrl: MANIFEST, ...opts });

async function cacheFile(contents?: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "venicode-update-"));
  const path = join(dir, "update-cache.json");
  if (contents !== undefined) await writeFile(path, contents, "utf8");
  return path;
}

function serve(body: unknown, init: ResponseInit = {}): {
  fetchImpl: typeof fetch;
  calls: Array<{ url: string; init?: RequestInit }>;
} {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
      ...init,
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function failing(error: unknown): typeof fetch {
  return (async () => {
    throw error;
  }) as unknown as typeof fetch;
}

describe("compareVersions", () => {
  it("orders by major, minor then patch", () => {
    expect(compareVersions("1.0.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("0.2.0", "0.10.0")).toBeLessThan(0);
    expect(compareVersions("0.1.3", "0.1.3")).toBe(0);
  });

  it("tolerates a v prefix and a prerelease tag", () => {
    expect(compareVersions("v1.2.0", "1.2.0")).toBe(0);
    expect(compareVersions("1.2.0-rc.1", "1.2.0")).toBe(0);
  });
});

describe("updateCheckDisabled", () => {
  it("stays quiet in CI and when told to", () => {
    expect(updateCheckDisabled({ CI: "true" })).toBe(true);
    expect(updateCheckDisabled({ VENICODE_NO_UPDATE_CHECK: "1" })).toBe(true);
    expect(updateCheckDisabled({ NO_UPDATE_NOTIFIER: "1" })).toBe(true);
    expect(updateCheckDisabled({})).toBe(false);
  });
});

describe("checkForUpdate", () => {
  const env = {}; // no CI

  it("reports a newer version", async () => {
    const { fetchImpl } = serve({ version: "0.3.0", url: "https://venicode.example/changelog" });
    const notice = await check({
      current: "0.1.0",
      env,
      fetchImpl,
      cachePath: await cacheFile(),
    });

    expect(notice).toEqual({
      current: "0.1.0",
      latest: "0.3.0",
      kind: "errata",
      url: "https://venicode.example/changelog",
    });
  });

  it("calls a major bump a new season", async () => {
    const { fetchImpl } = serve({ version: "1.0.0" });
    const notice = await check({
      current: "0.9.0",
      env,
      fetchImpl,
      cachePath: await cacheFile(),
    });
    expect(notice?.kind).toBe("new season");
  });

  it("says nothing when already current or ahead", async () => {
    const { fetchImpl } = serve({ version: "0.1.0" });
    expect(
      await check({ current: "0.1.0", env, fetchImpl, cachePath: await cacheFile() }),
    ).toBeNull();
    expect(
      await check({ current: "0.2.0", env, fetchImpl, cachePath: await cacheFile() }),
    ).toBeNull();
  });

  it("sends nothing that identifies the user", async () => {
    const { fetchImpl, calls } = serve({ version: "9.0.0" });
    await check({ current: "0.1.0", env, fetchImpl, cachePath: await cacheFile() });

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.url).toBe(MANIFEST);
    expect(call!.url).not.toContain("?"); // no version, no id, no query at all
    expect(call!.init?.method ?? "GET").toBe("GET");
    expect(call!.init?.body).toBeUndefined();
    expect(call!.init?.headers).toBeUndefined();
    expect(call!.init?.credentials).toBe("omit");
  });

  it("makes no request at all when disabled", async () => {
    const { fetchImpl, calls } = serve({ version: "9.0.0" });
    const notice = await check({
      current: "0.1.0",
      env,
      disabled: true,
      fetchImpl,
      cachePath: await cacheFile(),
    });
    expect(notice).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("makes no request in CI", async () => {
    const { fetchImpl, calls } = serve({ version: "9.0.0" });
    await check({
      current: "0.1.0",
      env: { CI: "1" },
      fetchImpl,
      cachePath: await cacheFile(),
    });
    expect(calls).toHaveLength(0);
  });

  it("stays silent when the network fails", async () => {
    const notice = await check({
      current: "0.1.0",
      env,
      fetchImpl: failing(new Error("ENOTFOUND")),
      cachePath: await cacheFile(),
    });
    expect(notice).toBeNull();
  });

  it("stays silent on a timeout", async () => {
    const notice = await check({
      current: "0.1.0",
      env,
      fetchImpl: failing(new DOMException("aborted", "AbortError")),
      cachePath: await cacheFile(),
    });
    expect(notice).toBeNull();
  });

  it("ignores a manifest that is not a version", async () => {
    const { fetchImpl } = serve({ version: "latest" });
    expect(
      await check({ current: "0.1.0", env, fetchImpl, cachePath: await cacheFile() }),
    ).toBeNull();
  });

  it("caches the answer and does not ask again within the day", async () => {
    const path = await cacheFile();
    const { fetchImpl, calls } = serve({ version: "0.4.0" });
    const now = () => 1_000_000;

    const first = await check({ current: "0.1.0", env, fetchImpl, cachePath: path, now });
    const second = await check({ current: "0.1.0", env, fetchImpl, cachePath: path, now });

    expect(first?.latest).toBe("0.4.0");
    expect(second?.latest).toBe("0.4.0");
    expect(calls).toHaveLength(1);

    const written: unknown = JSON.parse(await readFile(path, "utf8"));
    expect(written).toMatchObject({ checkedAt: 1_000_000, latest: "0.4.0" });
  });

  it("asks again once the cache is a day old", async () => {
    const path = await cacheFile(
      JSON.stringify({ checkedAt: 0, latest: "0.2.0" }),
    );
    const { fetchImpl, calls } = serve({ version: "0.5.0" });
    const notice = await check({
      current: "0.1.0",
      env,
      fetchImpl,
      cachePath: path,
      now: () => 25 * 60 * 60 * 1000,
    });

    expect(calls).toHaveLength(1);
    expect(notice?.latest).toBe("0.5.0");
  });

  it("survives a corrupt cache file", async () => {
    const { fetchImpl } = serve({ version: "0.6.0" });
    const notice = await check({
      current: "0.1.0",
      env,
      fetchImpl,
      cachePath: await cacheFile("{not json"),
    });
    expect(notice?.latest).toBe("0.6.0");
  });
});

describe("a manifest that is not what it should be", () => {
  const env = {};
  const ESC = "\u001b";

  it("takes nothing for a version but three numbers", async () => {
    for (const version of [`9.9.9${ESC}]0;owned\u0007`, `9.9${ESC}[2J`, "9.9", "9.9.9\nrm -rf", "9.9.9-rc.1", " 9.9.9"]) {
      const { fetchImpl } = serve({ version });
      expect(await check({ current: "0.1.0", env, fetchImpl, cachePath: await cacheFile() })).toBeNull();
    }
    const { fetchImpl } = serve({ version: "v9.9.9" });
    expect((await check({ current: "0.1.0", env, fetchImpl, cachePath: await cacheFile() }))?.latest).toBe("9.9.9");
  });

  it("drops a link that is not a plain https address", async () => {
    for (const url of [`https://x.example/${ESC}[2J`, "http://x.example/", "javascript:alert(1)", "https://x.example/a b", "https://", 7]) {
      const { fetchImpl } = serve({ version: "9.9.9", url });
      const notice = await check({ current: "0.1.0", env, fetchImpl, cachePath: await cacheFile() });
      expect(notice?.latest).toBe("9.9.9");
      expect(notice?.url).toBeUndefined();
    }
  });

  it("holds the cache to the same rules", async () => {
    const poisoned = JSON.stringify({ checkedAt: 0, latest: `9.9.9${ESC}[2J`, url: `https://x.example/${ESC}c` });
    const { fetchImpl, calls } = serve({ version: "0.2.0" });
    const notice = await check({ current: "0.1.0", env, fetchImpl, cachePath: await cacheFile(poisoned), now: () => 1000 });
    // Not believed, so the manifest is asked instead.
    expect(calls).toHaveLength(1);
    expect(notice?.latest).toBe("0.2.0");
  });

  it("prints nothing that acts on the terminal, whatever it is handed", () => {
    const text = formatNotice({ current: "0.1.0", latest: `9${ESC}[2J`, kind: "errata", url: `https://x.example/${ESC}]0;t\u0007` });
    expect(text).not.toContain(ESC);
    expect(text).not.toContain("\u0007");
  });
});

describe("formatNotice", () => {
  it("uses the house vocabulary", () => {
    expect(formatNotice({ current: "0.1.0", latest: "0.1.1", kind: "errata" })).toContain("Errata");
    expect(
      formatNotice({ current: "0.9.0", latest: "1.0.0", kind: "new season" }),
    ).toContain("new season");
  });

  it("includes the link when there is one", () => {
    const text = formatNotice({
      current: "0.1.0",
      latest: "0.2.0",
      kind: "errata",
      url: "https://venicode.example/changelog",
    });
    expect(text).toContain("https://venicode.example/changelog");
  });
});

describe("the manifest address", () => {
  it("is a plain https file on the project's own domain", () => {
    const url = new URL(MANIFEST_URL);
    expect(url.protocol).toBe("https:");
    expect(url.hostname).toBe("venicode.com");
    expect(url.search).toBe("");
  });

  it("when empty, means no request at all", async () => {
    const { fetchImpl, calls } = serve({ version: "9.0.0" });
    const notice = await checkForUpdate({ manifestUrl: "", current: "0.1.0", env: {}, fetchImpl, cachePath: await cacheFile() });
    expect(notice).toBeNull();
    expect(calls).toHaveLength(0);
  });
});

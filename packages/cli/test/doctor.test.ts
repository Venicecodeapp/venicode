import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VeniceClient, type PrivacyTier } from "@venicode/venice";
import { describeChecks, examine, type Check } from "../src/doctor.js";

const catalogue = {
  data: [
    { id: "open-one", model_spec: { privacy: "anonymized", traits: ["default_code"], capabilities: { optimizedForCode: true } } },
    { id: "private-one", model_spec: { privacy: "private", availableContextTokens: 128000, pricing: { input: { usd: 0.5 }, output: { usd: 2 } }, capabilities: { optimizedForCode: true } } },
  ],
};

/** Venice as far as the check talks to it; `key` is what the account endpoint answers. */
function venice(over: { key?: () => Response; models?: () => Response } = {}) {
  const asked: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    asked.push(`${init?.method ?? "GET"} ${String(url).replace("https://api.venice.ai/api/v1", "")}`);
    if (String(url).includes("/models")) return over.models?.() ?? Response.json(catalogue);
    return over.key?.() ?? Response.json({ data: { balances: { USD: 12.5 } } });
  }) as unknown as typeof fetch;
  return { asked, client: (tier: PrivacyTier) => (apiKey: string) => new VeniceClient({ apiKey, tier, fetchImpl, retry: { retries: 0 } }) };
}

const project = async (files: Record<string, string> = {}): Promise<string> => {
  const cwd = await mkdtemp(join(tmpdir(), "venicode-doctor-"));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(cwd, path, ".."), { recursive: true });
    await writeFile(join(cwd, path), text);
  }
  return cwd;
};
const named = (checks: Check[], name: string): Check => checks.find((c) => c.name === name)!;

describe("venicode --doctor", () => {
  let home: string | undefined;
  let envKey: string | undefined;
  beforeEach(async () => {
    home = process.env.HOME;
    envKey = process.env.VENICE_API_KEY;
    process.env.HOME = await mkdtemp(join(tmpdir(), "venicode-home-"));
    process.env.USERPROFILE = process.env.HOME;
    delete process.env.VENICE_API_KEY;
  });
  afterEach(() => {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    if (envKey === undefined) delete process.env.VENICE_API_KEY;
    else process.env.VENICE_API_KEY = envKey;
  });

  it("says ready when a task would run, and which model it would use", async () => {
    const cwd = await project({ "AGENTS.md": "Be kind." });
    const { asked, client } = venice();
    const checks = await examine({ cwd, tier: "private", key: "k", client: client("private") });
    expect(checks.filter((c) => c.state === "fail")).toEqual([]);
    expect(named(checks, "Model").text).toBe('private-one at "private", 128k window, $0.5 in / $2 out per million tokens');
    expect(named(checks, "Account").text).toBe("the key works; balance $12.50");
    expect(named(checks, "Instructions").text).toContain("has a file");
    // Nothing of the project goes anywhere: two plain questions to Venice and no more.
    expect(asked).toEqual(["GET /models?type=text", "GET /api_keys/rate_limits"]);
    expect(describeChecks(checks, "0.1.0", cwd)).toMatch(/Ready\./);
  });

  it("names what stands in the way: no key, an old Node, a rules file that cannot be read", async () => {
    const cwd = await project({ ".venicode/charter.json": "{ not json", ".venicode/mcp.json": "{ nor this" });
    const { asked, client } = venice();
    const checks = await examine({ cwd, tier: "private", key: null, node: "20.11.0", client: client("private") });
    expect(named(checks, "Node.js")).toMatchObject({ state: "fail", fix: expect.stringContaining("22") });
    expect(named(checks, "API key")).toMatchObject({ state: "fail", fix: expect.stringContaining("VENICE_API_KEY") });
    expect(named(checks, "Rules")).toMatchObject({ state: "fail", text: expect.stringContaining("not valid JSON") });
    expect(named(checks, "MCP servers")).toMatchObject({ state: "fail", text: expect.stringContaining("not valid JSON") });
    // The list is public, so the model is still checked; the account is not asked about without a key.
    expect(named(checks, "Model").state).toBe("ok");
    expect(asked).toEqual(["GET /models?type=text"]);
    const said = describeChecks(checks, "0.1.0", cwd);
    expect(said).toContain("4 things stand in the way.");
    expect(said).not.toContain("Ready");
  });

  it("tells a rejected key from a network that is down, and a tier nothing meets", async () => {
    const cwd = await project();
    const rejected = venice({ key: () => new Response('{"error":"Authentication failed"}', { status: 401 }) });
    expect(named(await examine({ cwd, tier: "private", key: "bad", client: rejected.client("private") }), "Account")).toMatchObject({ state: "fail", text: "Venice rejected the key" });

    const down = venice({ models: () => { throw new TypeError("fetch failed"); } });
    const checks = await examine({ cwd, tier: "private", key: "k", client: down.client("private") });
    expect(named(checks, "Venice")).toMatchObject({ state: "fail", text: expect.stringContaining("could not be reached") });
    expect(checks.some((c) => c.name === "Model" || c.name === "Account")).toBe(false);

    const tee = venice();
    expect(named(await examine({ cwd, tier: "tee", key: "k", client: tee.client("tee") }), "Model")).toMatchObject({ state: "fail", text: expect.stringContaining('"tee"') });
    const asked = venice();
    expect(named(await examine({ cwd, tier: "private", key: "k", model: "open-one", client: asked.client("private") }), "Model").state).toBe("fail");
  });

  it("warns about a key that git would commit, and about servers not yet agreed to", async () => {
    const cwd = await project({ ".env.local": "VENICE_API_KEY=abc\n", ".venicode/mcp.json": JSON.stringify({ servers: { docs: { command: "node" } } }) });
    execFileSync("git", ["init", "-q"], { cwd });
    const { client } = venice();
    const checks = await examine({ cwd, tier: "private", client: client("private") });
    expect(named(checks, "API key")).toMatchObject({ state: "warn", fix: expect.stringContaining(".gitignore") });
    expect(named(checks, "MCP servers")).toMatchObject({ state: "warn", text: "1, not started yet" });
    expect(named(checks, "Git").text).toBe("this folder is a repository");

    await writeFile(join(cwd, ".gitignore"), ".env.local\n");
    expect(named(await examine({ cwd, tier: "private", client: client("private") }), "API key")).toMatchObject({ state: "ok", text: "found in .env.local" });
    expect(describeChecks(checks, "0.1.0", cwd)).toMatch(/Ready\. 2 things are worth a look\./);
  });
});

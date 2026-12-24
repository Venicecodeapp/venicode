import { execFileSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Agent, type AgentEvent, type AgentOptions } from "../src/agent.js";
import { Charter, DEFAULT_CHARTER } from "../src/charter.js";
import { VeniceClient } from "@venicode/venice";
import { fetchTool, htmlToText } from "../src/tools/fetch.js";
import { searchTool } from "../src/tools/search.js";
import { globTool, grepTool } from "../src/tools/registry.js";
import { callsTools, ctxFor, says, scriptedClient, streamOf, tempProject } from "./helpers.js";

/** What the agent can reach: the right files, a page on the web, and a helper to look around. */

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });

describe("searching a git repository", () => {
  async function repo(files: Record<string, string>) {
    const cwd = await tempProject(files);
    git(cwd, "init", "-q");
    return cwd;
  }

  it("leaves out what .gitignore leaves out, in every folder", async () => {
    const cwd = await repo({
      ".gitignore": "generated/\n*.log\n", "src/.gitignore": "local.ts\n",
      "src/a.ts": "needle\n", "src/local.ts": "needle\n", "generated/a.ts": "needle\n", "b.log": "needle\n",
    });
    expect(await grepTool.execute({ pattern: "needle" }, ctxFor(cwd))).toBe("src/a.ts:1: needle");
    expect(await globTool.execute({ pattern: "**/*.ts" }, ctxFor(cwd))).toBe("src/a.ts");
  });

  it("still searches an ignored folder that is named", async () => {
    const cwd = await repo({ ".gitignore": "generated/\n", "generated/a.ts": "needle\n" });
    expect(await grepTool.execute({ pattern: "needle", path: "generated" }, ctxFor(cwd))).toBe("generated/a.ts:1: needle");
    expect(await grepTool.execute({ pattern: "needle", path: "generated/a.ts" }, ctxFor(cwd))).toBe("generated/a.ts:1: needle");
  });

  it("says that ignored files were left out when it finds nothing", async () => {
    const cwd = await repo({ ".gitignore": "generated/\n", "a.ts": "", "generated/a.ts": "needle\n" });
    expect(await grepTool.execute({ pattern: "needle" }, ctxFor(cwd))).toContain(".gitignore");
    expect(await globTool.execute({ pattern: "*.zip" }, ctxFor(cwd))).toContain(".gitignore");
  });

  it("knows files that are new, gone, oddly named, or in a repository inside this one", async () => {
    const cwd = await repo({ "gone.ts": "needle\n", "kept.ts": "needle\n", "node_modules/x/i.ts": "needle\n", ".venicode/ridotto/1/daybook.jsonl": "needle\n" });
    git(cwd, "add", "gone.ts", "kept.ts");
    git(cwd, "commit", "-qm", "x");
    await rm(join(cwd, "gone.ts"));
    await writeFile(join(cwd, "yeni dosya ğ.ts"), "needle\n");
    await mkdir(join(cwd, "inner"));
    await writeFile(join(cwd, "inner/c.ts"), "needle\n");
    git(join(cwd, "inner"), "init", "-q");
    const found = (await grepTool.execute({ pattern: "needle", files_only: true }, ctxFor(cwd))).split("\n").sort();
    expect(found).toEqual(["inner/c.ts", "kept.ts", "yeni dosya ğ.ts"]);
    expect(await globTool.execute({ pattern: "gone.ts" }, ctxFor(cwd))).toContain("No files match");
  });

  it("does not run a program that the repository's git settings name", async () => {
    const cwd = await repo({ "a.ts": "needle\n" });
    git(cwd, "config", "core.fsmonitor", "touch ran-by-git; false");
    await grepTool.execute({ pattern: "needle" }, ctxFor(cwd));
    const { client } = scriptedClient([says("ok")]);
    await new Agent({ client, model: "m", cwd }).run("hi");
    expect(await globTool.execute({ pattern: "ran-by-git" }, ctxFor(cwd))).toContain("No files match");
  });
});

describe("fetch", () => {
  let server: Server;
  let base: string;
  const seen: Array<{ url: string; headers: Record<string, unknown> }> = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      seen.push({ url: req.url!, headers: req.headers });
      const send = (type: string, body: string | Buffer, status = 200, more = {}) => res.writeHead(status, { "content-type": type, ...more }).end(body);
      if (req.url === "/page") return send("text/html; charset=utf-8", "<title>T</title><script>evil()</script><h1>Hello &amp; welcome</h1><p>One<br>two</p>");
      if (req.url === "/long") return send("text/plain", "0123456789".repeat(10_000));
      if (req.url === "/here") return send("text/plain", "", 302, { location: "/page" });
      if (req.url === "/away") return send("text/plain", "", 302, { location: "https://example.com/other" });
      if (req.url === "/round") return send("text/plain", "", 302, { location: "/round" });
      if (req.url === "/image") return send("image/png", Buffer.from([1, 2]));
      if (req.url === "/turkish") return send("text/plain; charset=iso-8859-9", Buffer.from([0xfd, 0xfe])); // ış
      if (req.url === "/hang") return;
      return send("text/plain", "nothing here", 404);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });
  const get = (path: string, more = {}, signal?: AbortSignal) => fetchTool.execute({ url: base + path, ...more }, { ...ctxFor("/"), ...(signal ? { signal } : {}) });

  it("reads a page as text and sends nothing about the user", async () => {
    const text = await get("/page");
    expect(text).toContain("# Hello & welcome\n\nOne\ntwo");
    expect(text).not.toContain("evil");
    expect(Object.keys(seen.at(-1)!.headers).sort()).toEqual(["accept", "accept-encoding", "accept-language", "connection", "host", "sec-fetch-mode", "user-agent"]);
  });

  it("gives a long page in parts", async () => {
    const first = await get("/long");
    expect(first).toMatch(/offset: 40000/);
    expect(await get("/long", { offset: 99_995 })).toContain("56789");
  });

  it("follows a redirect on the same site, and asks again for another one", async () => {
    expect(await get("/here")).toContain("Hello");
    await expect(get("/away")).rejects.toThrow("https://example.com/other");
    await expect(get("/round")).rejects.toThrow(/redirect/i);
  });

  it("reads other alphabets, and refuses what is not text", async () => {
    expect(await get("/turkish")).toContain("ış");
    await expect(get("/image")).rejects.toThrow("image/png");
    await expect(get("/gone")).rejects.toThrow(/404/);
    for (const url of ["file:///etc/passwd", "ftp://x.com/", "http://user:pw@x.com/", "nonsense"]) {
      await expect(fetchTool.execute({ url }, ctxFor("/"))).rejects.toThrow();
    }
  });

  it("stops at once when interrupted", async () => {
    const stop = new AbortController();
    const waiting = get("/hang", {}, stop.signal);
    setTimeout(() => stop.abort(), 30);
    await expect(waiting).rejects.toThrow(/Interrupted/);
  });

  it("asks first, showing the address as it will be used, unless the user has a rule for that site", async () => {
    const script = () => [callsTools([{ name: "fetch", args: { url: `${base}\\page` } }]), says("ok")];
    const asked: string[] = [];
    const cwd = await tempProject();
    await new Agent({ client: scriptedClient(script()).client, model: "m", cwd, approve: async (r) => (asked.push(r.target, r.preview.title), false) }).run("x");
    expect(asked).toEqual([`${base}/page`, `fetch ${base}/page`]);

    const rules = [...DEFAULT_CHARTER.rules, { tool: "fetch", match: `${base}/*`, decision: "allow" as const, source: "user" as const }];
    const events: AgentEvent[] = [];
    await new Agent({
      client: scriptedClient(script()).client, model: "m", cwd, charter: new Charter({ ...DEFAULT_CHARTER, rules }),
      approve: async () => false, onEvent: (e) => events.push(e),
    }).run("x");
    expect(events).toContainEqual(expect.objectContaining({ type: "tool-end", name: "fetch", ok: true }));
  });
});

describe("search", () => {
  const hits = [
    { title: "zod\u001b[2J  docs", url: "https://zod.dev/api", content: "Schemas\nand more. ".repeat(60), date: "2026-05-01" },
    { title: "", url: "https://example.com/b", content: "", date: "" },
    { title: "A script", url: "javascript:alert(1)", content: "x", date: "" },
  ];
  /** Venice with a search endpoint next to the model, which answers from `script`. */
  function venice(script: string[], search: () => Response = () => Response.json({ query: "q", results: hits })) {
    const searches: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
    let i = 0;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      if (!String(url).endsWith("/augment/search")) return new Response(streamOf(script[i++]!), { status: 200 });
      searches.push({ url: String(url), body: JSON.parse(init.body as string), headers: init.headers as Record<string, string> });
      return search();
    }) as unknown as typeof fetch;
    return { client: new VeniceClient({ apiKey: "k", fetchImpl, retry: { retries: 0 } }), searches };
  }
  const ask = (client: VeniceClient) => ({ ...ctxFor("/"), search: (query: string, limit: number) => client.search(query, { limit }) });

  it("asks Venice, and gives the model a list it can read on from", async () => {
    const { client, searches } = venice([]);
    const out = await searchTool.execute({ query: "zod parse errors", limit: 5 }, ask(client));
    expect(searches).toHaveLength(1);
    expect(searches[0]!.url).toBe("https://api.venice.ai/api/v1/augment/search");
    expect(searches[0]!.body).toEqual({ query: "zod parse errors", limit: 5, search_provider: "brave" });
    expect(searches[0]!.headers.authorization).toBe("Bearer k");
    // One line each, without the page's control characters, and only real web addresses.
    expect(out.split("\n\n")).toHaveLength(2);
    expect(out).toMatch(/^1\. zod \[2J docs\n {3}https:\/\/zod\.dev\/api\n {3}2026-05-01 · Schemas and more\./);
    expect(out).toContain("2. (no title)\n   https://example.com/b");
    expect(out).not.toMatch(/\u001b|javascript:/);
    expect(out.length).toBeLessThan(700);
  });

  it("says so when nothing is found, when Venice refuses, and when there is nobody to ask", async () => {
    const none = venice([], () => Response.json({ query: "q", results: [] }));
    expect(await searchTool.execute({ query: "qqq" }, ask(none.client))).toContain('Nothing found for "qqq"');
    const broke = venice([], () => new Response('{"error":"Insufficient balance"}', { status: 402 }));
    await expect(searchTool.execute({ query: "q" }, ask(broke.client))).rejects.toThrow(/did not work: .*credit/);
    await expect(searchTool.execute({ query: "q" }, ctxFor("/"))).rejects.toThrow(/no web search/);
  });

  it("asks the user first for every query, and says where the words go", async () => {
    const script = () => [callsTools([{ name: "search", args: { query: " node 22 fetch timeout " } }]), says("ok")];
    const cwd = await tempProject();
    const asked: string[] = [];
    const refused = venice(script());
    const end = await new Agent({ client: refused.client, model: "m", cwd, approve: async (r) => (asked.push(r.target, r.preview.title, r.preview.body), false) }).run("x");
    expect(asked[0]).toBe("node 22 fetch timeout");
    expect(asked[1]).toBe("search the web for: node 22 fetch timeout");
    expect(asked[2]).toMatch(/Venice.*Brave Search.*plain text/);
    expect(refused.searches).toHaveLength(0);
    expect(end.messages.find((m) => m.role === "tool")?.content).toContain("did not approve");

    const agreed = venice(script());
    const events: AgentEvent[] = [];
    await new Agent({ client: agreed.client, model: "m", cwd, approve: async () => true, onEvent: (e) => events.push(e) }).run("x");
    expect(agreed.searches.map((s) => s.body.query)).toEqual(["node 22 fetch timeout"]);
    expect(events).toContainEqual(expect.objectContaining({ type: "tool-end", name: "search", ok: true }));
  });

  it("is not something a helper or the sealed tier can do", async () => {
    const sealed = new VeniceClient({ apiKey: "k", tier: "sealed", fetchImpl: (async () => Response.json({ results: hits })) as unknown as typeof fetch });
    await expect(sealed.search("q")).rejects.toThrow(/sealed/);
    const { client, searches } = venice([
      callsTools([{ name: "explore", args: { task: "find it" } }]),
      callsTools([{ name: "search", args: { query: "q" } }]),
      says("helper done"),
      says("done"),
    ]);
    await new Agent({ client, model: "m", cwd: await tempProject(), approve: async () => true }).run("x");
    expect(searches).toHaveLength(0);
  });
});

describe("a web page as text", () => {
  it("keeps code, lists and links, and leaves the rest of the machinery out", () => {
    const text = htmlToText(
      `<head><style>p{}</style></head><nav><a href="/x">Menu</a></nav><main><h2>Use</h2><ul><li>One</li><li>Two <b>x</b></li></ul>
       <pre><code>if (a &lt; b) {\n    go();\n}</code></pre><p>See   <a href="/docs">the docs</a> &#8212; &#x27;q&#x27;</p></main><!-- <p>no</p> -->`,
      "https://example.com/a/",
    );
    expect(text).toBe("## Use\n\n- One\n- Two x\n\n```\nif (a < b) {\n    go();\n}\n```\n\nSee [the docs](https://example.com/docs) — 'q'");
  });

  it("copes with broken pages, quickly", () => {
    expect(htmlToText("a < b and <p>unclosed <a href=", "https://e.com")).toContain("a < b and");
    const began = performance.now();
    htmlToText("<".repeat(300_000) + "<!--".repeat(50_000) + "<script>".repeat(50_000), "https://e.com");
    expect(performance.now() - began).toBeLessThan(2_000);
  });
});

async function play(script: string[], files: Record<string, string>, options: Partial<AgentOptions> = {}) {
  const cwd = await tempProject(files);
  const { client, requests } = scriptedClient(script);
  const events: AgentEvent[] = [];
  const agent = new Agent({ client, model: "m", cwd, approve: async () => true, onEvent: (e) => events.push(e), ...options });
  const result = await agent.run("task");
  return { cwd, agent, result, requests: requests as any[], events };
}

describe("explore", () => {
  it("sends a helper that can only read, and gets its answer and nothing else", async () => {
    const { requests, events, result } = await play(
      [
        callsTools([{ name: "explore", args: { task: "Where is the price worked out?" } }]),
        callsTools([{ name: "grep", args: { pattern: "price" } }]), // the helper
        callsTools([{ name: "write", args: { path: "a.ts", content: "ruined" } }]), // which may not
        says("In a.ts:1."), // the helper's answer
        says("Found it."),
      ],
      { "a.ts": "const price = 1;\n" },
    );
    expect(requests[1].tools.map((t: any) => t.function.name).sort()).toEqual(["glob", "grep", "read"]);
    expect(requests[1].messages.at(-1).content).toContain("Where is the price worked out?");
    expect(requests[3].messages.at(-1).content).toContain("no such tool");
    const back = requests[4].messages;
    expect(back.at(-1)).toMatchObject({ role: "tool", content: "In a.ts:1." });
    expect(back).toHaveLength(4); // system, task, call, answer: the search itself stays out
    expect(result.finalText).toBe("Found it.");
    expect(events.filter((e) => e.type === "helper")).toMatchObject([{ question: "Where is the price worked out?", name: "grep", target: "price" }]);
    expect(events.filter((e) => e.type === "tool-end").map((e) => (e as any).name)).toEqual(["explore"]);
    expect(requests[1].prompt_cache_key).not.toBe(requests[0].prompt_cache_key);
  });

  it("does not bother the user with the helper's questions, and stays inside the project", async () => {
    let asked = 0;
    const outside = await tempProject({ "secret.txt": "outside" });
    const { requests } = await play(
      [callsTools([{ name: "explore", args: { task: "look" } }]), callsTools([{ name: "read", args: { path: join(outside, "secret.txt") } }]), says("no"), says("ok")],
      {}, { approve: async () => (asked++, true) },
    );
    expect(asked).toBe(0);
    expect(requests[2].messages.at(-1).content).toContain("nobody to ask");
  });

  it("counts what the helper costs", async () => {
    const priced = (body: string, usd: number) => body.replace(/"choices"/, `"cost":{"usd":${usd}},"choices"`);
    const { agent } = await play([
      priced(callsTools([{ name: "explore", args: { task: "look" } }]), 0.01), priced(says("found"), 0.02), priced(says("ok"), 0.04),
    ], {});
    expect(agent.costUsd).toBeCloseTo(0.07);
  });

  it("says when the helper did not get to the end", async () => {
    const look = callsTools([{ name: "glob", args: { pattern: "*" } }]);
    const { requests } = await play([callsTools([{ name: "explore", args: { task: "look" } }]), ...Array.from({ length: 25 }, () => look), says("ok")], {});
    expect(requests.at(-1).messages.at(-1).content).toMatch(/ran out of turns/);
  });
});

describe("a search on screen", () => {
  it("says what is looked for, and where unless that is everywhere", async () => {
    const { events } = await play(
      [callsTools([{ name: "grep", args: { pattern: "price" } }, { name: "glob", args: { pattern: "*.ts", path: "src" } }, { name: "read", args: { path: "src/a.ts" } }]), says("ok")],
      { "src/a.ts": "price" },
    );
    expect(events.filter((e) => e.type === "tool-start").map((e) => (e as any).label)).toEqual(["price", "*.ts in src", undefined]);
  });
});

describe("a content filter", () => {
  it("is named as what ended the answer", async () => {
    for (const text of ["", "Half an"]) {
      const { result } = await play([says(text).replace('"stop"', '"content_filter"')], {});
      expect(result.reason).toBe("filtered");
    }
  });
});

describe("questions to the user", () => {
  it("come one at a time, even when the calls run together", async () => {
    const outside = await tempProject({ "a.txt": "A", "b.txt": "B" });
    let open = 0;
    let most = 0;
    const { requests } = await play(
      [callsTools(["a.txt", "b.txt"].map((f) => ({ name: "read", args: { path: join(outside, f) } }))), says("ok")],
      {},
      { approve: async () => { most = Math.max(most, ++open); await new Promise((r) => setTimeout(r, 10)); open--; return true; } },
    );
    expect(most).toBe(1);
    expect(requests[1].messages.filter((m: any) => m.role === "tool").map((m: any) => m.content.trim())).toEqual([expect.stringContaining("A"), expect.stringContaining("B")]);
  });

  it("are not asked any more after an interrupt", async () => {
    const outside = await tempProject({ "a.txt": "A", "b.txt": "B" });
    const stop = new AbortController();
    let asked = 0;
    const { result } = await play(
      [callsTools(["a.txt", "b.txt"].map((f) => ({ name: "read", args: { path: join(outside, f) } })))], {},
      { signal: stop.signal, approve: () => { asked++; stop.abort(); return new Promise((r) => setTimeout(() => r(false), 10)); } },
    );
    expect(result.reason).toBe("aborted");
    await new Promise((r) => setTimeout(r, 30));
    expect(asked).toBe(1);
  });
});

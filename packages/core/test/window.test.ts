/**
 * The loop around the requests: a window that fills in one turn, a provider
 * that says no, a summary that cannot be made, an answer stopped half way,
 * and calls that depend on one another.
 */
import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { VeniceClient, type Message } from "@venicode/venice";
import { Agent, type AgentEvent } from "../src/agent.js";
import { Daybook } from "../src/daybook.js";
import { compact, estimateTokens, fitWithin } from "../src/ledger.js";
import { DEFAULT_TOOLS, ToolRegistry } from "../src/tools/registry.js";
import { callsTools, says, streamOf, tempProject } from "./helpers.js";

type Body = { messages: Array<{ role: string; content: string | null; tool_calls?: unknown[] }>; tools?: unknown[] };

/** Tokens as a provider that counts four characters to one would count them. */
const counted = (body: Body): number => Math.ceil(JSON.stringify(body.messages).length / 4);
const isSummary = (body: Body): boolean => body.tools === undefined && body.messages.length === 1;

/** A stand-in for Venice that answers each request with what `answer` returns. */
function provider(answer: (body: Body, n: number) => string | Response) {
  const requests: Body[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as Body;
    requests.push(body);
    const reply = answer(body, requests.length);
    return typeof reply === "string" ? new Response(streamOf(reply), { status: 200 }) : reply;
  }) as unknown as typeof fetch;
  return { client: new VeniceClient({ apiKey: "test", fetchImpl, retry: { sleep: async () => undefined } }), requests };
}

const tooLong = (): Response =>
  new Response(JSON.stringify({ error: "Your request exceeds the model's maximum context length. Please reduce the length of the messages." }), {
    status: 400,
    headers: { "content-type": "application/json" },
  });

const lines = (n: number, word: string): string => Array.from({ length: n }, (_, i) => `${word} line ${i} ${"x".repeat(60)}`).join("\n") + "\n";

describe("a window that fills in one turn", () => {
  it("never sends more than the model takes, however many results one turn brings", async () => {
    const WINDOW = 32_000;
    const files = Object.fromEntries(["a", "b", "c", "d"].map((name) => [`src/${name}.ts`, lines(800, name)]));
    const cwd = await tempProject(files);
    const { client, requests } = provider((body, n) => {
      if (counted(body) > WINDOW) return tooLong();
      if (isSummary(body)) return says("SUMMARY");
      return n === 1 ? callsTools(Object.keys(files).map((path) => ({ name: "read", args: { path } }))) : says("compared");
    });
    const events: AgentEvent[] = [];
    const agent = new Agent({ client, model: "m", cwd, registry: new ToolRegistry(DEFAULT_TOOLS), contextLimit: WINDOW, onEvent: (e) => events.push(e) });

    const result = await agent.run("Compare src/a.ts, b.ts, c.ts and d.ts");
    expect(result.reason).toBe("stop");
    expect(result.finalText).toBe("compared");
    expect(Math.max(...requests.map(counted))).toBeLessThanOrEqual(WINDOW);
    expect(events.some((e) => e.type === "ledger" && e.elided > 0)).toBe(true);
    // Every file is still there in part, and says how to get the rest.
    const last = JSON.stringify(requests.at(-1)!.messages);
    for (const name of ["a", "b", "c", "d"]) expect(last).toContain(`${name} line 0 `);
    expect(last).toContain("Read it again with offset and limit");

    // And the session is not stuck afterwards.
    expect((await agent.run("ok, just say hi")).reason).toBe("stop");
  });

  it("comes back from a refusal: believes in a smaller window and sends again", async () => {
    // The catalogue says 64k; the model takes 20k.
    const REAL = 20_000;
    const cwd = await tempProject({ "big.txt": lines(1000, "big") });
    const { client, requests } = provider((body, n) => {
      if (counted(body) > REAL) return tooLong();
      if (isSummary(body)) return says("SUMMARY");
      return n === 1 ? callsTools([{ name: "read", args: { path: "big.txt" } }]) : says("read it");
    });
    const events: AgentEvent[] = [];
    const agent = new Agent({ client, model: "m", cwd, registry: new ToolRegistry(DEFAULT_TOOLS), contextLimit: 64_000, onEvent: (e) => events.push(e) });

    const result = await agent.run("read big.txt");
    expect(result).toMatchObject({ reason: "stop", finalText: "read it" });
    expect(requests.map(counted).filter((tokens) => tokens > REAL)).toHaveLength(1);
    expect(events.filter((e) => e.type === "notice").map((e) => (e as { text: string }).text)).toEqual([
      "Venice refused the request as too long for the model, so older turns were folded and it was sent again.",
    ]);
    expect((await agent.run("and again")).reason).toBe("stop");
  });

  it("passes the refusal on when there is nothing left to cut", async () => {
    const cwd = await tempProject({});
    const { client } = provider(() => tooLong());
    const agent = new Agent({ client, model: "m", cwd, registry: new ToolRegistry(DEFAULT_TOOLS), contextLimit: 64_000 });
    await expect(agent.run("hello")).rejects.toThrow(/maximum context length/);
  });

  it("cuts the largest results first and leaves the small ones whole", () => {
    const tool = (id: string, chars: number): Message => ({ role: "tool", tool_call_id: id, content: `${id}:${"y".repeat(chars)}` });
    const messages: Message[] = [
      { role: "system", content: "s" },
      { role: "user", content: "the task, word for word" },
      { role: "assistant", content: null, tool_calls: ["a", "b", "c"].map((id) => ({ id, type: "function" as const, function: { name: "read", arguments: "{}" } })) },
      tool("a", 40_000),
      tool("b", 24_000),
      tool("c", 800),
    ];
    const { messages: out, elided } = fitWithin(messages, 8_000);
    expect(estimateTokens(out)).toBeLessThanOrEqual(8_000);
    expect(elided).toBe(2);
    expect(out[5]).toBe(messages[5]);
    expect(out[1]).toBe(messages[1]);
    expect(out[3]!.content!.startsWith("a:yyyy")).toBe(true);
    expect(out[3]!.content!.match(/dropped by the ledger/g)).toHaveLength(1);
    // Nothing to do when it fits.
    expect(fitWithin(messages, 100_000)).toEqual({ messages, elided: 0 });
  });
});

describe("a model with far more room than a session should use", () => {
  async function session(compactAt: number | undefined, window: number | undefined) {
    const names = ["a", "b", "c", "d", "e", "f"];
    const cwd = await tempProject(Object.fromEntries(names.map((name) => [`${name}.txt`, lines(60, name)])));
    const script = names.map((name) => callsTools([{ name: "read", args: { path: `${name}.txt` } }]));
    let step = 0;
    let summaries = 0;
    const { client, requests } = provider((body) => {
      if (isSummary(body)) {
        summaries++;
        return says("SUMMARY");
      }
      return script[step++] ?? says("all read");
    });
    const agent = new Agent({
      client,
      model: "m",
      cwd,
      registry: new ToolRegistry(DEFAULT_TOOLS),
      ledger: { keepRecent: 2 },
      ...(window !== undefined ? { contextLimit: window } : {}),
      ...(compactAt !== undefined ? { compactAt } : {}),
    });
    expect((await agent.run("read the six files")).reason).toBe("stop");
    return { summaries, largest: Math.max(...requests.filter((body) => !isSummary(body)).map(counted)) };
  }

  it("folds at the size it was told to, not at three quarters of a million", async () => {
    const capped = await session(5_000, 1_000_000);
    expect(capped.summaries).toBeGreaterThan(0);
    expect(capped.largest).toBeLessThan(7_000);

    // Left to the window alone, nothing is folded in a session this small.
    const free = await session(Infinity, 1_000_000);
    expect(free.summaries).toBe(0);
    expect(free.largest).toBeGreaterThan(7_000);
    // Nor by default: the default is far above a session of a few files.
    expect((await session(undefined, 1_000_000)).summaries).toBe(0);
  });

  it("folds a model whose window nobody knows, instead of growing until it is refused", async () => {
    expect((await session(5_000, undefined)).summaries).toBeGreaterThan(0);
  });
});

describe("a summary that cannot be made", () => {
  const filler = (word: string) => lines(60, word);

  async function longSession(summaryAnswer: () => string | Response) {
    const cwd = await tempProject({ "a.txt": filler("a"), "b.txt": filler("b"), "c.txt": filler("c"), "d.txt": filler("d") });
    let summaries = 0;
    const script = ["a.txt", "b.txt", "c.txt", "d.txt"].map((path) => callsTools([{ name: "read", args: { path } }]));
    let step = 0;
    const { client, requests } = provider((body) => {
      if (isSummary(body)) {
        summaries++;
        return summaryAnswer();
      }
      return script[step++] ?? says("all read");
    });
    const events: AgentEvent[] = [];
    const agent = new Agent({ client, model: "m", cwd, registry: new ToolRegistry(DEFAULT_TOOLS), contextLimit: 6_000, ledger: { keepRecent: 2 }, onEvent: (e) => events.push(e) });
    return { agent, events, requests, summaries: () => summaries };
  }

  it("does not end the task while the conversation still fits", async () => {
    const t = await longSession(() => new Response("Inference processing failed", { status: 500 }));
    const result = await t.agent.run("read the four files");
    expect(result).toMatchObject({ reason: "stop", finalText: "all read" });
    expect(t.summaries()).toBeGreaterThan(0);
    const notices = t.events.filter((e) => e.type === "notice").map((e) => (e as { text: string }).text);
    expect(notices[0]).toMatch(/^The older turns could not be summarised: .*500/);
  });

  it("is not taken when a filter withheld it", async () => {
    const withheld = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "I cannot" }, finish_reason: "content_filter" }] })}\n\ndata: [DONE]\n\n`;
    const t = await longSession(() => withheld);
    expect((await t.agent.run("read the four files")).reason).toBe("stop");
    expect(JSON.stringify(t.requests.at(-1)!.messages)).not.toContain("I cannot");
  });
});

describe("the latest request", () => {
  it("is kept word for word through a second folding and a third", async () => {
    const user = (content: string): Message => ({ role: "user", content });
    const said = (content: string): Message => ({ role: "assistant", content });
    const summaries = provider(() => says("SUMMARY OF IT ALL"));
    const options = { contextLimit: 2_000, keepRecent: 1 };
    const pad = "p".repeat(1500);

    let messages: Message[] = [
      { role: "system", content: "s" },
      user("FIRST TASK: say hello"),
      said(`hello ${pad}`),
      user("rename the function to fooBar, NOT foo_bar"),
      said(`working on it ${pad}`),
      said("still working"),
    ];
    for (let round = 0; round < 3; round++) {
      const result = await compact(messages, summaries.client, "m", options);
      expect(result.summarised).toBeGreaterThan(0);
      const wire = JSON.stringify(result.messages);
      expect(wire).toContain("FIRST TASK: say hello");
      expect(wire).toContain("rename the function to fooBar, NOT foo_bar");
      // Once, not once per folding.
      expect(wire.match(/word for word\]/g)).toHaveLength(1);
      messages = [...result.messages, said(`more work ${round} ${pad}`), said(`and more ${round}`)];
    }
  });
});

describe("an answer stopped half way", () => {
  it("ends the run as aborted and keeps what was shown", async () => {
    const cwd = await tempProject({});
    const daybook = await Daybook.create(cwd, { cwd, model: "m", tier: "private", task: "t" });
    const stop = new AbortController();
    const encoder = new TextEncoder();
    const first = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "I have started and will now" } }] })}\n\n`;
    const requests: Body[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(init.body as string) as Body);
      if (requests.length > 1) return new Response(streamOf(says("carried on")), { status: 200 });
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(first));
            init.signal?.addEventListener("abort", () => controller.error(new DOMException("This operation was aborted", "AbortError")));
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const events: AgentEvent[] = [];
    const agent = new Agent({
      client: new VeniceClient({ apiKey: "test", fetchImpl }),
      model: "m",
      cwd,
      daybook,
      onEvent: (e) => {
        events.push(e);
        if (e.type === "text") setTimeout(() => stop.abort(), 5);
      },
    });

    const result = await agent.run("write a long answer", { signal: stop.signal });
    expect(result.reason).toBe("aborted");
    expect(events.at(-1)).toEqual({ type: "done", reason: "aborted" });
    expect(daybook.messages.at(-1)).toEqual({
      role: "assistant",
      content: "I have started and will now\n\n[venicode] The user stopped this answer here.",
    });

    // The next message follows an answer, not another message of the user's.
    expect((await agent.run("go on")).finalText).toBe("carried on");
    expect(requests[1]!.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
  });
});

describe("calls that depend on one another", () => {
  it("run in the order the model asked for them", async () => {
    const cwd = await tempProject({ "config.json": '{ "port": 3000 }\n' });
    const build = `node -e "const fs=require('fs');fs.mkdirSync('dist');fs.writeFileSync('dist/out.txt', fs.readFileSync('config.json','utf8'))"`;
    let n = 0;
    const { client, requests } = provider(() =>
      [
        callsTools([{ name: "read", args: { path: "config.json" } }]),
        callsTools([
          { name: "edit", args: { path: "config.json", old_string: "3000", new_string: "8080" } },
          { name: "read", args: { path: "config.json" } },
          { name: "bash", args: { command: build } },
          { name: "read", args: { path: "dist/out.txt" } },
          { name: "grep", args: { pattern: "port", path: "dist" } },
        ]),
        says("done"),
      ][n++]!,
    );
    const started: string[] = [];
    const agent = new Agent({
      client,
      model: "m",
      cwd,
      registry: new ToolRegistry(DEFAULT_TOOLS),
      approve: async () => true,
      onEvent: (e) => e.type === "tool-start" && started.push(e.name),
    });
    await agent.run("change the port and build");

    expect(started).toEqual(["read", "edit", "read", "bash", "read", "grep"]);
    const replies = requests[2]!.messages.filter((m) => m.role === "tool").map((m) => m.content ?? "");
    expect(replies[2]).toContain('"port": 8080'); // the read after the edit
    expect(replies[4]).toContain('"port": 8080'); // the file the build wrote
    expect(replies[5]).toContain("dist/out.txt:1:");
    expect(await readFile(join(cwd, "dist/out.txt"), "utf8")).toContain("8080");
  });
});

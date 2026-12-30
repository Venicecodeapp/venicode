import { writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { VeniceClient } from "@venicode/venice";
import { describe, it, expect } from "vitest";
import { Agent, type AgentEvent } from "../src/agent.js";
import { Daybook } from "../src/daybook.js";
import { describeUse } from "../src/use.js";
import { callsTools, says, scriptedClient, tempProject } from "./helpers.js";

const ev = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;
/** The same scripted turn, with something added before it. */
const with_ = (extra: object, turn: string) => ev(extra) + turn;
const usage = (prompt_tokens: number) => ({ prompt_tokens, completion_tokens: 1, total_tokens: prompt_tokens + 1 });

describe("what a session costs", () => {
  it("adds up over turns, tasks and restarts", async () => {
    const cwd = await tempProject({ "a.ts": "1" });
    const events: AgentEvent[] = [];
    const turn = (usd: number, body: string) => with_({ usage: usage(10), cost: { usd } }, body);
    const { client } = scriptedClient([
      turn(0.01, callsTools([{ name: "read", args: { path: "a.ts" } }])),
      turn(0.02, says("done")),
      turn(0.03, says("again")),
    ]);
    const daybook = await Daybook.create(cwd, { cwd, model: "m", tier: "private", task: "t" });
    const agent = new Agent({ client, model: "m", cwd, daybook, onEvent: (e) => events.push(e) });
    await agent.run("go");
    expect(agent.costUsd).toBeCloseTo(0.03);
    expect(events.filter((e) => e.type === "usage").at(-1)).toMatchObject({ tokens: 10 });

    const reopened = new Agent({ client, model: "m", cwd, daybook: await Daybook.open(cwd, daybook.id) });
    await reopened.run("more");
    expect(reopened.costUsd).toBeCloseTo(0.06);
    expect((await Daybook.open(cwd, daybook.id)).info.costUsd).toBeCloseTo(0.06);
  });

  it("counts what was sent and written by kind, over restarts and not into a copy", async () => {
    const cwd = await tempProject();
    const counted = { prompt_tokens: 1000, completion_tokens: 300, total_tokens: 1300, prompt_tokens_details: { cached_tokens: 750 }, completion_tokens_details: { reasoning_tokens: 200 } };
    const { client } = scriptedClient([with_({ usage: counted }, says("one")), with_({ usage: counted }, says("two"))]);
    const daybook = await Daybook.create(cwd, { cwd, model: "m", tier: "private", task: "t" });
    await new Agent({ client, model: "m", cwd, daybook }).run("go");
    const again = new Agent({ client, model: "m", cwd, daybook: await Daybook.open(cwd, daybook.id) });
    await again.run("more");
    expect(again.tokensUsed).toEqual({ requests: 2, input: 2000, cached: 1500, output: 600, thinking: 400 });
    expect(describeUse(again.tokensUsed)).toEqual([
      "Sent: 2,000 tokens in 2 requests, 1,500 of them (75%) from Venice's cache",
      "Written by the model: 600 tokens, 400 of them thinking",
    ]);
    expect((await Daybook.fork(cwd, daybook.id)).info.used).toBeUndefined();
  });

  it("is unknown, not free, when nobody says", async () => {
    const { client } = scriptedClient([says("hi")]);
    const agent = new Agent({ client, model: "m", cwd: await tempProject() });
    await agent.run("go");
    expect(agent.costUsd).toBeNull();
  });
});

describe("a spending limit", () => {
  const turn = (usd: number, body: string) => with_({ usage: usage(10), cost: { usd } }, body);

  it("lets the request that crosses it finish, and sends no more", async () => {
    const cwd = await tempProject({ "a.ts": "1" });
    const { client, requests } = scriptedClient([
      turn(0.04, callsTools([{ name: "read", args: { path: "a.ts" } }])),
      turn(0.04, callsTools([{ name: "read", args: { path: "a.ts" } }])),
      turn(0.04, says("never asked for")),
    ]);
    const daybook = await Daybook.create(cwd, { cwd, model: "m", tier: "private", task: "t" });
    const agent = new Agent({ client, model: "m", cwd, daybook, maxCostUsd: 0.05 });
    const end = await agent.run("go");
    expect(end.reason).toBe("budget");
    expect(requests).toHaveLength(2);
    // The calls of the last request were answered, so the record can be carried on.
    expect(end.messages.at(-1)).toMatchObject({ role: "tool", content: expect.stringContaining("1") });

    // The limit is the session's: reopened with the same one, nothing more is sent.
    const again = new Agent({ client, model: "m", cwd, daybook: await Daybook.open(cwd, daybook.id), maxCostUsd: 0.05 });
    expect((await again.run("more")).reason).toBe("budget");
    expect(requests).toHaveLength(2);
    // Raised, it goes on.
    const raised = new Agent({ client, model: "m", cwd, daybook: await Daybook.open(cwd, daybook.id), maxCostUsd: 1 });
    expect((await raised.run("more")).reason).toBe("stop");
  });

  it("does not stop a session whose cost nobody knows", async () => {
    const { client } = scriptedClient([says("hi")]);
    const end = await new Agent({ client, model: "m", cwd: await tempProject(), maxCostUsd: 0.01 }).run("go");
    expect(end.reason).toBe("stop");
  });
});

describe("an answer that the spending limit cuts", () => {
  const catalogue = JSON.stringify({ data: [{ id: "m", model_spec: { privacy: "private", availableContextTokens: 1_000_000, maxCompletionTokens: 100_000, pricing: { input: { usd: 1 }, output: { usd: 5 } }, capabilities: { supportsFunctionCalling: true } } }] });
  /** One answer cut for length; a second request would fail the test. */
  async function cutClient(answer: string) {
    const bodies: Array<Record<string, unknown>> = [];
    const client = new VeniceClient({
      apiKey: "test",
      fetchImpl: (async (url: string, init: RequestInit) => {
        if (String(url).includes("/models")) return new Response(catalogue);
        bodies.push(JSON.parse(init.body as string) as Record<string, unknown>);
        if (bodies.length > 1) throw new Error("one request too many");
        return new Response(answer);
      }) as unknown as typeof fetch,
    });
    await client.models();
    return { client, bodies };
  }
  const cut = (delta: object) => ev({ usage: usage(10), cost: { usd: 0.045 } }) + ev({ choices: [{ index: 0, delta, finish_reason: "length" }] }) + "data: [DONE]\n\n";

  it("ends there, instead of asking the model to go on", async () => {
    const { client, bodies } = await cutClient(cut({ content: "half an ans" }));
    const end = await new Agent({ client, model: "m", cwd: await tempProject(), maxCostUsd: 0.05 }).run("go");
    expect(end).toMatchObject({ reason: "budget", finalText: "half an ans" });
    const most = bodies[0]!.max_completion_tokens as number;
    expect(most).toBeLessThanOrEqual(10_000);
    expect(most).toBeGreaterThan(5_000);
  });

  it("does not run a call that came in half", async () => {
    const cwd = await tempProject();
    const { client } = await cutClient(cut({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "write", arguments: '{"path":"a.ts","content":"hal' } }] }));
    const end = await new Agent({ client, model: "m", cwd, maxCostUsd: 0.05 }).run("go");
    expect(end.reason).toBe("budget");
    expect(end.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "c1" });
    expect(existsSync(join(cwd, "a.ts"))).toBe(false);
  });

  it("sends no limit of its own without a spending limit", async () => {
    const { client, bodies } = await cutClient(says("hi"));
    await new Agent({ client, model: "m", cwd: await tempProject() }).run("go");
    expect(bodies[0]).not.toHaveProperty("max_completion_tokens");
  });
});

describe("folding the conversation when asked", () => {
  it("sends a summary in place of the older turns, counts its cost, and keeps the record whole", async () => {
    const cwd = await tempProject();
    const talk = Array.from({ length: 6 }, (_, i) => says(`answer ${i}`));
    const summary = with_({ usage: usage(10), cost: { usd: 0.5 } }, says("FILES\nnone"));
    const { client, requests } = scriptedClient([...talk, summary, says("after")]);
    const daybook = await Daybook.create(cwd, { cwd, model: "m", tier: "private", task: "t" });
    const agent = new Agent({ client, model: "m", cwd, daybook });
    for (let i = 0; i < 6; i++) await agent.run(`question ${i}`);
    const recorded = agent.messages.length;

    const folded = await agent.compactNow();
    expect(folded).toMatchObject({ summarised: expect.any(Number) });
    expect(folded!.summarised).toBeGreaterThan(0);
    expect(agent.compacted).toBe(true);
    expect(agent.costUsd).toBeCloseTo(0.5);
    expect(agent.messages).toHaveLength(recorded);

    await agent.run("and now?");
    const sent = requests.at(-1)!.messages as Array<{ role: string; content: string }>;
    expect(sent.length).toBeLessThan(recorded);
    expect(sent.some((m) => m.content?.includes("FILES"))).toBe(true);
    expect(sent.at(-1)!.content).toBe("and now?");
  });

  it("is remembered, so reopening the session does not pay for the summary again", async () => {
    const cwd = await tempProject();
    const talk = Array.from({ length: 6 }, (_, i) => says(`answer ${i}`));
    const { client, requests } = scriptedClient([...talk, says("FILES\nnone"), says("after"), says("later")]);
    const daybook = await Daybook.create(cwd, { cwd, model: "m", tier: "private", task: "t" });
    const agent = new Agent({ client, model: "m", cwd, daybook });
    for (let i = 0; i < 6; i++) await agent.run(`question ${i}`);
    await agent.compactNow();
    await agent.run("and now?");
    const before = (requests.at(-1)!.messages as unknown[]).length;

    // Another process: the summary is still what is sent, and no request is spent on a new one.
    const reopened = new Agent({ client, model: "m", cwd, daybook: await Daybook.open(cwd, daybook.id), contextLimit: 1_000_000 });
    expect(reopened.compacted).toBe(true);
    await reopened.run("one more");
    expect(requests).toHaveLength(9);
    const sent = requests.at(-1)!.messages as Array<{ role: string; content: string }>;
    expect(sent).toHaveLength(before + 2);
    expect(sent.some((m) => m.content?.includes("FILES"))).toBe(true);
    expect(sent.at(-1)!.content).toBe("one more");
    expect(reopened.messages.length).toBeGreaterThan(sent.length);
    // Never two user messages in a row: the summary travels with the first request.
    expect(sent.some((m, i) => m.role === "user" && sent[i + 1]?.role === "user")).toBe(false);
    expect(sent[1]!.content).toMatch(/^question 0\n\n\[Earlier in this session, summarised\]/);
  });

  it("is not taken from a file that does not fit the record", async () => {
    const cwd = await tempProject();
    const { client, requests } = scriptedClient([says("one"), says("two")]);
    const daybook = await Daybook.create(cwd, { cwd, model: "m", tier: "private", task: "t" });
    await new Agent({ client, model: "m", cwd, daybook }).run("first");
    await daybook.flush();
    for (const bad of ['{"folded":99,"summary":"x"}', '{"folded":1,"summary":"x"}', "not json", '{"folded":2,"summary":""}']) {
      await writeFile(join(daybook.dir, "ledger.json"), bad);
      expect(new Agent({ client, model: "m", cwd, daybook: await Daybook.open(cwd, daybook.id) }).compacted).toBe(false);
    }
    await new Agent({ client, model: "m", cwd, daybook: await Daybook.open(cwd, daybook.id) }).run("second");
    expect((requests.at(-1)!.messages as unknown[]).length).toBe(4);
  });

  it("leaves the conversation alone when the summary comes back empty", async () => {
    const cwd = await tempProject();
    const talk = Array.from({ length: 6 }, (_, i) => says(`answer ${i}`));
    const { client, requests } = scriptedClient([...talk, says("  \n"), says("after")]);
    const agent = new Agent({ client, model: "m", cwd });
    for (let i = 0; i < 6; i++) await agent.run(`question ${i}`);

    await expect(agent.compactNow()).rejects.toThrow(/answered the request for a summary with nothing/);
    expect(agent.compacted).toBe(false);
    await agent.run("and now?");
    // Everything is still sent: 6 questions and answers, the system prompt and the new question.
    expect((requests.at(-1)!.messages as unknown[]).length).toBe(14);
  });

  it("says when there is nothing old enough", async () => {
    const { client } = scriptedClient([says("hi")]);
    const agent = new Agent({ client, model: "m", cwd: await tempProject() });
    await agent.run("go");
    expect(await agent.compactNow()).toBeNull();
  });
});

describe("a reasoning model's thinking", () => {
  it("goes back with its tool calls, and is dropped once the request is answered", async () => {
    const cwd = await tempProject({ "a.ts": "1" });
    const think = (text: string) => ({ choices: [{ index: 0, delta: { reasoning_content: text } }] });
    const events: AgentEvent[] = [];
    const { client, requests } = scriptedClient([
      with_(think("look at "), with_(think("a.ts"), callsTools([{ name: "read", args: { path: "a.ts" } }]))),
      says("done"),
      says("second answer"),
    ]);
    const agent = new Agent({ client, model: "m", cwd, onEvent: (e) => events.push(e) });
    await agent.run("first");
    await agent.run("second");

    const thoughts = (i: number) => (requests[i] as any).messages.map((m: any) => m.reasoning_content).filter(Boolean);
    expect(thoughts(1)).toEqual(["look at a.ts"]);
    expect(thoughts(2)).toEqual([]);
    expect(events.filter((e) => e.type === "thinking")).toHaveLength(1);
  });
});

describe("the size of the conversation", () => {
  it("follows what Venice counts, so a low guess does not run past the window", async () => {
    const run = async (counted: number) => {
      const cwd = await tempProject();
      const { client } = scriptedClient([
        with_({ usage: usage(counted) }, says("one")),
        says("summary or two"), says("two"), says("three"),
      ]);
      const compactions: AgentEvent[] = [];
      const agent = new Agent({
        client, model: "m", cwd, contextLimit: 40_000, ledger: { keepRecent: 1 },
        onEvent: (e) => { if (e.type === "ledger") compactions.push(e); },
      });
      await agent.run("x".repeat(40_000)); // about 10,000 estimated tokens
      await agent.run("next");
      return { compactions: compactions.length, size: agent.wireTokens };
    };
    expect((await run(11_500)).compactions).toBe(0);
    expect((await run(35_000)).compactions).toBeGreaterThan(0);
  });
});

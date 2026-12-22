import { describe, it, expect } from "vitest";
import { Agent, type AgentEvent } from "../src/agent.js";
import { Daybook } from "../src/daybook.js";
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

  it("is unknown, not free, when nobody says", async () => {
    const { client } = scriptedClient([says("hi")]);
    const agent = new Agent({ client, model: "m", cwd: await tempProject() });
    await agent.run("go");
    expect(agent.costUsd).toBeNull();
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

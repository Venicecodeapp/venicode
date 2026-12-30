import { describe, it, expect } from "vitest";
import { VeniceClient } from "../src/client.js";
import { affordableAnswer, parseModels, priceOf } from "../src/models.js";
import { sse, streamOf, DONE } from "./helpers.js";

const catalogue = {
  data: [{
    id: "m",
    model_spec: {
      privacy: "private",
      pricing: {
        input: { usd: 2 }, output: { usd: 10 }, cache_input: { usd: 0.2 },
        extended: { context_token_threshold: 200_000, input: { usd: 4 }, output: { usd: 20 } },
      },
    },
  }],
};
const price = parseModels(catalogue).get("m")!.price!;
const usage = (prompt: number, completion: number, cached = 0) => ({
  prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion,
  prompt_tokens_details: { cached_tokens: cached },
});

describe("the price of a request", () => {
  it("counts what came from the cache at the cache's price", () => {
    expect(priceOf(usage(100_000, 1_000), price)).toBeCloseTo(0.21);
    expect(priceOf(usage(100_000, 1_000, 90_000), price)).toBeCloseTo(0.02 + 0.018 + 0.01);
  });

  it("goes up for the whole request past the long-context line", () => {
    expect(priceOf(usage(300_000, 0), price)).toBeCloseTo(1.2);
  });

  it("is unknown, not zero, when the catalogue does not give both prices", () => {
    expect(parseModels({ data: [{ id: "x", model_spec: { pricing: { input: { usd: 1 } } } }] }).get("x")!.price).toBeNull();
  });
});

describe("the cost of a turn", () => {
  async function run(last: object, headers = {}, priced = true) {
    const client = new VeniceClient({
      apiKey: "k",
      fetchImpl: (async (url: string) =>
        url.includes("/models")
          ? Response.json(catalogue)
          : new Response(streamOf(sse({ choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] }), sse(last), DONE), { headers })) as unknown as typeof fetch,
    });
    if (priced) await client.models();
    return client.chat({ model: "m", messages: [] });
  }

  it("is what Venice says it is, and its own price list otherwise", async () => {
    expect((await run({ usage: usage(1_000_000, 0), cost: { usd: 0.5 } })).costUsd).toBe(0.5);
    expect((await run({ usage: usage(100_000, 0) })).costUsd).toBeCloseTo(0.2);
    expect((await run({})).costUsd).toBeNull();
  });

  it("comes with the balance when Venice sends it", async () => {
    expect((await run({}, { "x-venice-balance-usd": "3.25" })).balanceUsd).toBe(3.25);
    expect((await run({})).balanceUsd).toBeNull();
  });

  it("counts what was charged in DIEM, which an account that stakes pays with", async () => {
    // What Venice sends such an account: nothing in dollars, all of it in DIEM.
    const staked = await run({ usage: usage(120_000, 2_000), cost: { usd: 0, diem: 0.2134 } });
    expect(staked.costUsd).toBe(0.2134);
    // A request can use up the day's DIEM and finish in dollars.
    expect((await run({ usage: usage(120_000, 2_000), cost: { usd: 0.1, diem: 0.25 } })).costUsd).toBeCloseTo(0.35);
    expect((await run({ usage: usage(120_000, 2_000), cost: { usd: "0.1", diem: "0.25" } })).costUsd).toBeCloseTo(0.35);
    expect((await run({ usage: usage(120_000, 2_000), cost: { diem: 0.4 } })).costUsd).toBe(0.4);
  });

  it("does not take a charge of nothing for a request that used tokens", async () => {
    // Zero in both parts with the price known: the price list is the better guess.
    expect((await run({ usage: usage(100_000, 0), cost: { usd: 0, diem: 0 } })).costUsd).toBeCloseTo(0.2);
    expect((await run({ usage: usage(100_000, 0), cost: { usd: 0 } })).costUsd).toBeCloseTo(0.2);
    // With no price to set against it, Venice's zero stands.
    expect((await run({ usage: usage(100_000, 0), cost: { usd: 0, diem: 0 } }, {}, false)).costUsd).toBe(0);
    // And a request that used nothing did cost nothing.
    expect((await run({ usage: usage(0, 0), cost: { usd: 0, diem: 0 } })).costUsd).toBe(0);
  });

  it("comes with the DIEM balance next to the dollars", async () => {
    const staked = await run({}, { "x-venice-balance-usd": "0", "x-venice-balance-diem": "99.81" });
    expect(staked.balanceUsd).toBe(0);
    expect(staked.balanceDiem).toBe(99.81);
    // Left out, not zero, when Venice did not send it.
    expect("balanceDiem" in (await run({}, { "x-venice-balance-usd": "3.25" }))).toBe(false);
  });
});

describe("messages on the wire", () => {
  async function send(message: object) {
    let body: any;
    const client = new VeniceClient({
      apiKey: "k",
      fetchImpl: (async (_url: string, init: RequestInit) => {
        body = JSON.parse(init.body as string);
        return new Response(streamOf(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }), DONE));
      }) as unknown as typeof fetch,
    });
    await client.chat({ model: "m", messages: [message as never] });
    return body.messages[0];
  }

  it("carry pictures the way the API takes them", async () => {
    expect(await send({ role: "user", content: "what is this?", images: [{ name: "a.png", mediaType: "image/png", data: "AAAA" }] })).toEqual({
      role: "user",
      content: [
        { type: "text", text: "what is this?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    });
  });

  it("stay plain text without one", async () => {
    expect(await send({ role: "user", content: "hi" })).toEqual({ role: "user", content: "hi" });
  });

  it("take Gemini's signatures back exactly as they came, on the message and on each call", async () => {
    const message = {
      role: "assistant",
      content: null,
      thought_signature: "SIG-MSG",
      extra_content: { google: { thought_signature: "SIG-MSG" } },
      tool_calls: [
        {
          id: "c1",
          type: "function",
          function: { name: "read", arguments: '{"path":"a"}' },
          thought_signature: "SIG-CALL",
          extra_content: { google: { thought_signature: "SIG-CALL" } },
        },
      ],
    };
    expect(await send(message)).toEqual(message);
  });
});

describe("how long an answer the money pays for", () => {
  const model = (spec: object = {}) => parseModels({ data: [{ id: "m", model_spec: { availableContextTokens: 200_000, maxCompletionTokens: 50_000, pricing: { input: { usd: 1 }, output: { usd: 5 } }, ...spec } }] }).get("m");

  it("takes the prompt off first", () => {
    expect(affordableAnswer(model(), 10_000, 0.11)).toBe(20_000);
  });

  it("never asks for more than the model gives, or for next to nothing", () => {
    expect(affordableAnswer(model(), 10_000, 5)).toBeNull();
    expect(affordableAnswer(model(), 190_000, 0.3)).toBeNull();
    expect(affordableAnswer(model(), 10_000, 0)).toBe(256);
  });

  it("sets no limit when the catalogue does not say enough", () => {
    expect(affordableAnswer(undefined, 10, 1)).toBeNull();
    expect(affordableAnswer(model({ pricing: undefined }), 10, 0.01)).toBeNull();
    expect(affordableAnswer(model({ maxCompletionTokens: undefined }), 10, 0.01)).toBeNull();
  });
});

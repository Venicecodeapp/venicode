import { describe, it, expect } from "vitest";
import { VeniceClient } from "../src/client.js";
import { parseModels, priceOf } from "../src/models.js";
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
  async function run(last: object, headers = {}) {
    const client = new VeniceClient({
      apiKey: "k",
      fetchImpl: (async (url: string) =>
        url.includes("/models")
          ? Response.json(catalogue)
          : new Response(streamOf(sse({ choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] }), sse(last), DONE), { headers })) as unknown as typeof fetch,
    });
    await client.models();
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
});

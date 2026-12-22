import { describe, it, expect } from "vitest";
import { VeniceClient } from "../src/client.js";
import { VeniceHttpError } from "../src/errors.js";
import type { RetryNotice } from "../src/retry.js";
import { sse, streamOf, DONE } from "./helpers.js";

const good = sse({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] }) + DONE;
const half = sse({ choices: [{ index: 0, delta: { content: "do" } }] });
const ok = (body: string) => new Response(streamOf(body), { status: 200 });
const dropped = () => new TypeError("fetch failed", { cause: Object.assign(new Error(), { code: "ECONNRESET" }) });

/** Plays one step per request; a function throws or answers. */
function setup(...steps: (() => Response)[]) {
  const waits: number[] = [];
  const notices: RetryNotice[] = [];
  let calls = 0;
  const client = new VeniceClient({
    apiKey: "k",
    fetchImpl: (async () => steps[Math.min(calls++, steps.length - 1)]!()) as unknown as typeof fetch,
    retry: { random: () => 0.5, sleep: async (ms) => void waits.push(ms) },
  });
  let text = "";
  const chat = (signal?: AbortSignal) =>
    client.chat({ model: "m", messages: [], signal, onRetry: (n) => notices.push(n), onText: (t) => (text += t) });
  return { client, chat, waits, notices, calls: () => calls, text: () => text };
}
const status = (code: number, body = "", headers = {}) => () => new Response(body, { status: code, headers });
const failing = (err: () => Error) => () => { throw err(); };

describe("trying again", () => {
  it("gets through a busy server, waiting longer each time", async () => {
    const t = setup(status(503), status(500), status(429), () => ok(good));
    expect((await t.chat()).content).toBe("done");
    expect(t.waits).toEqual([1000, 2000, 4000]);
    expect(t.notices[0]).toEqual({ attempt: 1, of: 4, delayMs: 1000, reason: "Venice had a problem (503)" });
  });

  it("gets through a failed connection and an answer that stops halfway", async () => {
    const t = setup(failing(dropped), () => ok(half), () => ok(good));
    const turn = await t.chat();
    expect(turn.content).toBe("done"); // not "dodone"
    expect(t.notices.map((n) => n.reason)).toEqual(["the connection failed", "the answer was cut off"]);
  });

  it("waits as long as Venice asks", async () => {
    const t = setup(
      status(429, "", { "retry-after": "7" }),
      status(429, "", { "x-ratelimit-reset-requests": String(Date.now() + 20_000) }),
      () => ok(good),
    );
    await t.chat();
    expect(t.waits[0]).toBe(7000);
    expect(t.waits[1]).toBeGreaterThan(19_000);
    expect(t.waits[1]).toBeLessThanOrEqual(20_000);
  });

  it("does not sit out a wait of many minutes", async () => {
    const t = setup(status(429, "", { "retry-after": "3600" }));
    await expect(t.chat()).rejects.toThrow(/limiting requests/);
    expect(t.waits).toEqual([]);
  });

  it("gives up in the end, in words", async () => {
    const t = setup(failing(dropped));
    await expect(t.chat()).rejects.toThrow("Could not reach Venice (ECONNRESET). Check your internet connection.");
    expect(t.calls()).toBe(5);
  });

  it("does not repeat what will only fail again", async () => {
    for (const code of [400, 401, 402, 403, 404, 413]) {
      const t = setup(status(code, '{"error":"no"}'));
      await expect(t.chat(), String(code)).rejects.toBeInstanceOf(VeniceHttpError);
      expect(t.calls(), String(code)).toBe(1);
    }
  });

  it("stops at once when interrupted during the wait", async () => {
    const controller = new AbortController();
    const client = new VeniceClient({
      apiKey: "k",
      fetchImpl: (async () => new Response("", { status: 503 })) as unknown as typeof fetch,
    });
    const started = Date.now();
    const run = client.chat({ model: "m", messages: [], signal: controller.signal, onRetry: () => controller.abort() });
    await expect(run).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe("what an error says", () => {
  const message = (code: number, body: string) => new VeniceHttpError(code, body).message;

  it("is Venice's sentence, not the JSON around it", () => {
    expect(message(400, '{"error":"Model is overloaded","venice_request_id":"x"}')).toBe("Venice returned 400: Model is overloaded");
    expect(message(400, '{"error":{"message":"too long","code":"x"}}')).toBe("Venice returned 400: too long");
    expect(message(402, '{"error":"Insufficient balance"}')).toMatch(/^Not enough Venice credit.*: Insufficient balance$/);
  });

  it("is never a page of HTML", () => {
    expect(message(502, "<html><body>Bad gateway</body></html>")).toBe("Venice returned 502");
  });
});

describe("checking a key", () => {
  const check = (res: () => Response) =>
    new VeniceClient({ apiKey: "k", fetchImpl: (async () => res()) as unknown as typeof fetch }).checkKey();

  it("reports the balance of one that works and refuses one that does not", async () => {
    expect(await check(() => Response.json({ data: { balances: { USD: 12.5 } } }))).toEqual({ balanceUsd: 12.5 });
    expect(await check(() => Response.json({}))).toEqual({ balanceUsd: null });
    await expect(check(status(401, '{"error":"Authentication failed"}'))).rejects.toThrow(/rejected the API key/);
  });
});

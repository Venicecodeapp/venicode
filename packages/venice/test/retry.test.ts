import { describe, it, expect } from "vitest";
import { VeniceClient } from "../src/client.js";
import { VeniceHttpError, keyVerdict } from "../src/errors.js";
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
/** A stream that starts with 200 and then reports a failure, as Venice documents it. */
const midStream = (error: object) => () => ok(sse({ error }) + DONE);
/** A 429 whose window ends this many milliseconds from now, on Venice's clock. */
const limited = (endsIn: Record<string, number>) => () =>
  new Response('{"error":"Rate limit exceeded"}', {
    status: 429,
    headers: Object.fromEntries(Object.entries(endsIn).map(([name, ms]) => [name, String(Date.now() + ms)])),
  });
const failure = (t: { chat: () => Promise<unknown> }) => t.chat().then(() => { throw new Error("did not fail"); }, (err: VeniceHttpError) => err);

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

  it("does not repeat a request that Venice refused inside the stream", async () => {
    const tooLong = midStream({
      message: "Your request exceeds the model's maximum context.",
      type: "invalid_request_error",
      code: "context_length_exceeded",
      param: null,
    });
    const t = setup(tooLong);
    const err = await failure(t);
    expect(err).toBeInstanceOf(VeniceHttpError);
    // The agent loop recovers from this one, so it has to be told which it is.
    expect(err.isContextOverflow).toBe(true);
    expect(t.calls()).toBe(1);
    expect(t.notices).toEqual([]);

    const wrong = setup(midStream({ message: "tools.0.function.name is not a valid name", type: "invalid_request_error" }));
    await expect(wrong.chat()).rejects.toThrow("Venice reported an error mid-stream: tools.0.function.name is not a valid name");
    expect(wrong.calls()).toBe(1);
  });

  it("waits as long as an overloaded model asks inside the stream", async () => {
    const busy = midStream({ message: "The model is currently overloaded.", type: "server_error", code: "model_overloaded", retry_after: 20 });
    const t = setup(busy, busy, () => ok(good));
    expect((await t.chat()).content).toBe("done");
    expect(t.waits).toEqual([20_000, 20_000]);
    expect(t.notices[0]).toEqual({ attempt: 1, of: 4, delayMs: 20_000, reason: "Venice reported a problem" });
  });

  it("tries again after a failure of Venice's own inside the stream, waiting longer each time", async () => {
    const t = setup(midStream({ message: "Inference processing failed", type: "server_error" }), () => ok(sse({ error: "upstream failed" })), () => ok(good));
    expect((await t.chat()).content).toBe("done");
    expect(t.waits).toEqual([1000, 2000]);
  });

  it("does not sit out a long wait that was asked inside the stream", async () => {
    const t = setup(midStream({ message: "The model is currently overloaded.", type: "server_error", retry_after: 900 }));
    await expect(t.chat()).rejects.toThrow(/overloaded/);
    expect(t.waits).toEqual([]);
  });

  it("waits out the minute when this machine's clock is a little behind Venice's", async () => {
    // The window ends a minute after the request. Two seconds of difference
    // between the clocks used to make that "more than a minute" and no retry.
    const t = setup(limited({ "x-ratelimit-reset-requests": 62_000 }), () => ok(good));
    expect((await t.chat()).content).toBe("done");
    expect(t.waits[0]).toBeGreaterThan(61_000);
    expect(t.waits[0]).toBeLessThanOrEqual(62_000);
  });

  it("never waits longer for a window than a window can be", async () => {
    const t = setup(limited({ "x-ratelimit-reset-requests": 300_000 }), () => ok(good));
    await t.chat();
    expect(t.waits).toEqual([65_000]);
  });

  it("uses its own waits when the window is said to have ended already", async () => {
    // A clock that runs ahead. Asking again at once, four times, helped nobody.
    const past = limited({ "x-ratelimit-reset-requests": -10_000 });
    const t = setup(past, past, () => ok(good));
    await t.chat();
    expect(t.waits).toEqual([1000, 2000]);
  });

  it("waits a second at the least", async () => {
    const t = setup(limited({ "x-ratelimit-reset-requests": 150 }), status(429, "", { "retry-after": "0" }), () => ok(good));
    await t.chat();
    expect(t.waits).toEqual([1000, 1000]);
  });

  it("reads when the half minute of failed requests ends", async () => {
    const t = setup(limited({ "x-ratelimit-resets": 30_000 }), () => ok(good));
    await t.chat();
    expect(t.waits[0]).toBeGreaterThan(29_000);
    expect(t.waits[0]).toBeLessThanOrEqual(30_000);
  });

  it("waits for the later of two windows", async () => {
    const t = setup(limited({ "x-ratelimit-resets": 12_000, "x-ratelimit-reset-requests": 40_000 }), () => ok(good));
    await t.chat();
    expect(t.waits[0]).toBeGreaterThan(39_000);
    expect(t.waits[0]).toBeLessThanOrEqual(40_000);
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

describe("a 200 that is not a stream", () => {
  it("is an error with the page in it, and is not asked for again", async () => {
    const t = setup(() => new Response("<html><body>Sign in to Wi-Fi</body></html>", { headers: { "content-type": "text/html; charset=utf-8" } }));
    const err = await failure(t);
    expect(err).toBeInstanceOf(VeniceHttpError);
    expect(err.status).toBe(200);
    expect(err.body).toContain("Sign in to Wi-Fi");
    expect(err.message).toMatch(/^A web page came back instead of an answer from Venice\./);
    expect(t.calls()).toBe(1);
    expect(t.notices).toEqual([]);
  });

  it("shows the error that came as JSON", async () => {
    const t = setup(() => Response.json({ error: "Inference processing failed", venice_request_id: "019ad5f2" }));
    const err = await failure(t);
    expect(err.message).toBe("Venice answered without the stream that was asked for: Inference processing failed");
    expect(err.body).toContain("019ad5f2");
    expect(t.calls()).toBe(1);
  });

  it("is still read when it holds events under another name", async () => {
    // A string body is sent as text/plain.
    const t = setup(() => new Response(`: keep-alive\n\n${good}`, { status: 200 }));
    expect((await t.chat()).content).toBe("done");
    expect(t.text()).toBe("done");
  });

  it("is a stream when the header says so, whatever follows the type", async () => {
    const t = setup(() => new Response(streamOf(good), { headers: { "content-type": "text/event-stream; charset=utf-8" } }));
    expect((await t.chat()).content).toBe("done");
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

  it("reports what is staked and what came with the plan, next to the dollars", async () => {
    const balances = { USD: 0, DIEM: 100.023, BUNDLED_CREDITS: 25 };
    expect(await check(() => Response.json({ data: { accessPermitted: true, balances, rateLimits: [] } }))).toEqual({
      balanceUsd: 0,
      balanceDiem: 100.023,
      balanceBundledUsd: 25,
    });
    // Venice writes some amounts as strings.
    expect(await check(() => Response.json({ data: { balances: { USD: "50.23", DIEM: "0" } } }))).toEqual({ balanceUsd: 50.23, balanceDiem: 0 });
  });

  it("tells a wrong key from a good key that may not be used here", async () => {
    const verdict = (res: () => Response) => check(res).then(() => "works", keyVerdict);
    expect(await verdict(status(401, '{"error":"Authentication failed"}'))).toBe("wrong-key");
    expect(await verdict(status(403, '{"error":"This API key is restricted to configured IP addresses, and this request\'s source IP is not allowed"}'))).toBe("not-allowed");
    expect(await verdict(status(403, '{"error":"Unauthorized access"}'))).toBe("not-allowed");
    expect(await verdict(status(402, '{"error":"Insufficient USD or Diem balance to complete request."}'))).toBeNull();
  });
});

describe("searching the web", () => {
  function searching(...steps: (() => Response)[]) {
    const waits: number[] = [];
    let calls = 0;
    const client = new VeniceClient({
      apiKey: "k",
      fetchImpl: (async () => steps[Math.min(calls++, steps.length - 1)]!()) as unknown as typeof fetch,
      retry: { random: () => 0.5, sleep: async (ms) => void waits.push(ms) },
    });
    return { search: () => client.search("q"), waits, calls: () => calls };
  }
  const hits = () => Response.json({ results: [{ title: "T", url: "https://example.com", content: "c" }] });

  it("waits for a window to end the way a chat does", async () => {
    const t = searching(limited({ "x-ratelimit-resets": 30_000 }), limited({ "x-ratelimit-reset-requests": 300_000 }), hits);
    expect(await t.search()).toHaveLength(1);
    expect(t.waits[0]).toBeGreaterThan(29_000);
    expect(t.waits[1]).toBe(65_000);
  });

  it("words a refusal the same way, and does not repeat it", async () => {
    const t = searching(status(403, '{"error":"Unauthorized access"}'));
    const err = await t.search().catch((e: unknown) => e);
    expect((err as Error).message).toBe("Venice refused this request: Unauthorized access");
    expect(keyVerdict(err)).toBe("not-allowed");
    expect(t.calls()).toBe(1);
  });

  it("names a web page that answered in Venice's place", async () => {
    const t = searching(() => new Response("<html>Sign in</html>", { headers: { "content-type": "text/html" } }));
    await expect(t.search()).rejects.toThrow(/^A web page came back instead of an answer from Venice\./);
    expect(t.calls()).toBe(1);
  });
});

describe("an answer that drops half way", () => {
  const ask = (t: ReturnType<typeof setup>, keepFrom: number) => t.client.chat({ model: "m", messages: [], keepFrom });

  it("is handed over when there is enough of it, and asked for again when there is not", async () => {
    const kept = setup(() => ok(half), () => ok(good));
    expect(await ask(kept, 2)).toMatchObject({ content: "do", finishReason: "dropped", toolCalls: [] });
    expect(kept.calls()).toBe(1);
    const again = setup(() => ok(half), () => ok(good));
    expect(await ask(again, 3)).toMatchObject({ content: "done", finishReason: "stop" });
    expect(again.calls()).toBe(2);
  });

  it("is not handed over when the request itself was refused", async () => {
    const t = setup(() => ok(half + sse({ error: { type: "invalid_request_error", message: "no" } }) + DONE));
    await expect(ask(t, 2)).rejects.toThrow();
  });
});

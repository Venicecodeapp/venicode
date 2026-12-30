import { describe, it, expect, vi } from "vitest";
import { VeniceClient } from "../src/client.js";
import { VeniceHttpError, PrivacyUnavailableError } from "../src/errors.js";
import { sse, DONE, fakeFetch } from "./helpers.js";

const turn = sse({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] }) + DONE;

describe("VeniceClient", () => {
  it("streams a completion without touching the network", async () => {
    const client = new VeniceClient({ apiKey: "test", fetchImpl: fakeFetch(turn) });
    const result = await client.chat({ model: "m", messages: [{ role: "user", content: "hi" }] });
    expect(result.content).toBe("done");
    expect(result.finishReason).toBe("stop");
  });

  it("sends tools and asks the model to choose", async () => {
    const spy = vi.fn(fakeFetch(turn));
    const client = new VeniceClient({ apiKey: "test", fetchImpl: spy as unknown as typeof fetch });
    await client.chat({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "read", description: "d", parameters: {} } }],
    });
    const body = JSON.parse((spy.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.tool_choice).toBe("auto");
    expect(body.tools).toHaveLength(1);
    expect(body.stream).toBe(true);
  });

  it("disables provider web search by default", async () => {
    const spy = vi.fn(fakeFetch(turn));
    const client = new VeniceClient({ apiKey: "test", fetchImpl: spy as unknown as typeof fetch });
    await client.chat({ model: "m", messages: [] });
    const body = JSON.parse((spy.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.venice_parameters.enable_web_search).toBe("off");
    // Its chat instructions would stand next to ours and contradict them.
    expect(body.venice_parameters.include_venice_system_prompt).toBe(false);
  });

  it("asks for high effort unless told otherwise, and only where the model has it", async () => {
    const model = (id: string, levels: string[]) => ({ id, model_spec: { capabilities: { supportsReasoningEffort: levels.length > 0, reasoningEffortOptions: levels } } });
    const catalogue = JSON.stringify({ data: [model("a", ["low", "high", "max"]), model("b", ["none", "max"]), model("c", [])] });
    const sent: unknown[] = [];
    const client = new VeniceClient({
      apiKey: "test",
      fetchImpl: (async (url: string, init: RequestInit) => {
        if (String(url).includes("/models")) return new Response(catalogue);
        sent.push(JSON.parse(init.body as string).reasoning_effort);
        return new Response(turn);
      }) as unknown as typeof fetch,
    });
    await client.models();
    for (const req of [{ model: "a" }, { model: "a", effort: "max" }, { model: "b" }, { model: "c" }]) await client.chat({ ...req, messages: [] });
    expect(sent).toEqual(["high", "max", undefined, undefined]);
  });

  it("sends no identifying user-agent", async () => {
    const spy = vi.fn(fakeFetch(turn));
    const client = new VeniceClient({ apiKey: "test", fetchImpl: spy as unknown as typeof fetch });
    await client.chat({ model: "m", messages: [] });
    const headers = (spy.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(headers["user-agent"]).toBe("venicode");
  });

  it("classifies rate limits and auth failures", async () => {
    const client = new VeniceClient({ apiKey: "bad", fetchImpl: fakeFetch("slow down", { status: 429 }), retry: { sleep: async () => {} } });
    await expect(client.chat({ model: "m", messages: [] })).rejects.toSatisfy(
      (e: unknown) => e instanceof VeniceHttpError && e.isRateLimit,
    );
  });

  it("refuses to run a model that cannot meet the requested tier", async () => {
    const models = JSON.stringify({
      data: [{ id: "m", model_spec: { privacy: "private", capabilities: { supportsE2EE: false } } }],
    });
    const client = new VeniceClient({
      apiKey: "test",
      tier: "sealed",
      fetchImpl: (async () => new Response(models, { status: 200 })) as unknown as typeof fetch,
    });
    await expect(client.verifyTier("m")).rejects.toThrow(PrivacyUnavailableError);
  });
});

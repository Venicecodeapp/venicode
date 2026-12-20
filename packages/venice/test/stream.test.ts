import { describe, it, expect, vi } from "vitest";
import { collectStream, parseSSE, StreamAccumulator } from "../src/stream.js";
import { VeniceStreamError } from "../src/errors.js";
import type { ChatChunk } from "../src/types.js";
import { streamOf, sse, DONE } from "./helpers.js";

const chunk = (
  delta: NonNullable<ChatChunk["choices"]>[number]["delta"],
  finish: string | null = null,
): ChatChunk => ({ choices: [{ index: 0, delta, finish_reason: finish }] });

describe("parseSSE", () => {
  it("reassembles a JSON object split across network reads", async () => {
    const payload = JSON.stringify(chunk({ content: "hello" }));
    const half = Math.floor(payload.length / 2);
    const stream = streamOf(`data: ${payload.slice(0, half)}`, `${payload.slice(half)}\n\n`, DONE);

    const got = [];
    for await (const c of parseSSE(stream)) got.push(c);
    expect(got).toHaveLength(1);
    expect(got[0]?.choices?.[0]?.delta?.content).toBe("hello");
  });

  it("stops at [DONE] and ignores anything after it", async () => {
    const stream = streamOf(sse(chunk({ content: "a" })), DONE, sse(chunk({ content: "b" })));
    const got = [];
    for await (const c of parseSSE(stream)) got.push(c);
    expect(got).toHaveLength(1);
  });

  it("handles CRLF line endings", async () => {
    const stream = streamOf(`data: ${JSON.stringify(chunk({ content: "x" }))}\r\n\r\n`, DONE);
    const got = [];
    for await (const c of parseSSE(stream)) got.push(c);
    expect(got[0]?.choices?.[0]?.delta?.content).toBe("x");
  });

  it("throws on a malformed payload instead of silently dropping it", async () => {
    const stream = streamOf("data: {not json\n\n");
    await expect(async () => {
      for await (const _ of parseSSE(stream)) { /* drain */ }
    }).rejects.toThrow(VeniceStreamError);
  });

  it("flushes a final event that has no trailing blank line", async () => {
    const stream = streamOf(`data: ${JSON.stringify(chunk({ content: "tail" }))}`);
    const got = [];
    for await (const c of parseSSE(stream)) got.push(c);
    expect(got).toHaveLength(1);
  });
});

describe("StreamAccumulator", () => {
  it("concatenates tool call arguments fragmented across many deltas", () => {
    const acc = new StreamAccumulator();
    acc.push(chunk({ tool_calls: [{ index: 0, id: "call_1", function: { name: "edit", arguments: '{"pa' } }] }));
    acc.push(chunk({ tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts","old_str' } }] }));
    acc.push(chunk({ tool_calls: [{ index: 0, function: { arguments: 'ing":"x","new_string":"y"}' } }] }));
    acc.push(chunk({}, "tool_calls"));

    const turn = acc.result();
    expect(turn.toolCalls).toHaveLength(1);
    expect(JSON.parse(turn.toolCalls[0]!.function.arguments)).toEqual({
      path: "a.ts", old_string: "x", new_string: "y",
    });
    expect(turn.finishReason).toBe("tool_calls");
  });

  it("keeps parallel tool calls apart by index, not arrival order", () => {
    const acc = new StreamAccumulator();
    acc.push(chunk({ tool_calls: [{ index: 0, id: "a", function: { name: "read", arguments: '{"p' } }] }));
    acc.push(chunk({ tool_calls: [{ index: 1, id: "b", function: { name: "grep", arguments: '{"q' } }] }));
    acc.push(chunk({ tool_calls: [{ index: 1, function: { arguments: '":"TODO"}' } }] }));
    acc.push(chunk({ tool_calls: [{ index: 0, function: { arguments: '":"x.ts"}' } }] }));

    const calls = acc.result().toolCalls;
    expect(calls.map((c) => c.function.name)).toEqual(["read", "grep"]);
    expect(JSON.parse(calls[0]!.function.arguments)).toEqual({ p: "x.ts" });
    expect(JSON.parse(calls[1]!.function.arguments)).toEqual({ q: "TODO" });
  });

  it("handles a function name split across deltas", () => {
    const acc = new StreamAccumulator();
    acc.push(chunk({ tool_calls: [{ index: 0, id: "a", function: { name: "ba" } }] }));
    acc.push(chunk({ tool_calls: [{ index: 0, function: { name: "sh", arguments: "{}" } }] }));
    expect(acc.result().toolCalls[0]?.function.name).toBe("bash");
  });

  it("synthesises an id when the provider omits one", () => {
    const acc = new StreamAccumulator();
    acc.push(chunk({ tool_calls: [{ index: 0, function: { name: "read", arguments: "{}" } }] }));
    expect(acc.result().toolCalls[0]?.id).toBe("call_0");
  });

  it("infers tool_calls finish reason when the provider drops the field", () => {
    const acc = new StreamAccumulator();
    acc.push(chunk({ tool_calls: [{ index: 0, id: "a", function: { name: "read", arguments: "{}" } }] }));
    expect(acc.result().finishReason).toBe("tool_calls");
  });

  it("defaults empty arguments to {} so JSON.parse never throws downstream", () => {
    const acc = new StreamAccumulator();
    acc.push(chunk({ tool_calls: [{ index: 0, id: "a", function: { name: "glob" } }] }));
    expect(acc.result().toolCalls[0]?.function.arguments).toBe("{}");
  });

  it("streams text fragments to the callback as they arrive", () => {
    const seen: string[] = [];
    const acc = new StreamAccumulator((f) => seen.push(f));
    acc.push(chunk({ content: "Hel" }));
    acc.push(chunk({ content: "lo" }));
    expect(seen).toEqual(["Hel", "lo"]);
    expect(acc.result().content).toBe("Hello");
  });

  it("announces each tool call once, as soon as it is named", () => {
    const onStart = vi.fn();
    const acc = new StreamAccumulator(undefined, onStart);
    acc.push(chunk({ tool_calls: [{ index: 0, id: "a", function: { name: "bash", arguments: '{"c' } }] }));
    acc.push(chunk({ tool_calls: [{ index: 0, function: { arguments: 'md":"ls"}' } }] }));
    expect(onStart).toHaveBeenCalledOnce();
    expect(onStart).toHaveBeenCalledWith("bash", 0);
  });

  it("captures usage from the final chunk", () => {
    const acc = new StreamAccumulator();
    acc.push(chunk({ content: "x" }));
    acc.push({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    expect(acc.result().usage?.total_tokens).toBe(15);
  });
});

describe("collectStream", () => {
  it("consumes a realistic tool-calling stream end to end", async () => {
    const body =
      sse(chunk({ role: "assistant", content: "" })) +
      sse(chunk({ content: "Reading the file." })) +
      sse(chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read", arguments: "" } }] })) +
      sse(chunk({ tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] })) +
      sse(chunk({ tool_calls: [{ index: 0, function: { arguments: '"src/a.ts"}' } }] })) +
      sse(chunk({}, "tool_calls")) +
      DONE;

    const turn = await collectStream(streamOf(body));
    expect(turn.content).toBe("Reading the file.");
    expect(turn.toolCalls[0]?.function.name).toBe("read");
    expect(JSON.parse(turn.toolCalls[0]!.function.arguments)).toEqual({ path: "src/a.ts" });
  });
});

describe("collectStream — incomplete or failed streams", () => {
  it("throws when the connection drops before the model finishes", async () => {
    // Text arrived, then the body ended: no finish_reason, no [DONE].
    const stream = streamOf(sse(chunk({ content: "Let me" })));
    await expect(collectStream(stream)).rejects.toThrow(VeniceStreamError);
  });

  it("throws on an error carried inside a 200 stream", async () => {
    const stream = streamOf(sse(chunk({ content: "a" })), `data: ${JSON.stringify({ error: { message: "upstream overloaded" } })}\n\n`, DONE);
    await expect(collectStream(stream)).rejects.toThrow(/upstream overloaded/);
  });

  it("accepts a finished turn whose server omitted [DONE]", async () => {
    const stream = streamOf(sse(chunk({ content: "done." }, "stop")));
    const turn = await collectStream(stream);
    expect(turn.content).toBe("done.");
    expect(turn.finishReason).toBe("stop");
  });
});

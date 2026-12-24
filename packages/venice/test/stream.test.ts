import { describe, it, expect, vi } from "vitest";
import { collectStream, parseSSE, StreamAccumulator } from "../src/stream.js";
import { VeniceHttpError, VeniceStreamError } from "../src/errors.js";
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

describe("tool calls from a server that sends no index", () => {
  const whole = (id: string | undefined, name: string, args: string) =>
    chunk({ tool_calls: [{ ...(id ? { id } : {}), type: "function", function: { name, arguments: args } }] });

  it("starts a new call with each new id", () => {
    // Two calls, each sent whole. Read as index 0 they became one call named "readgrep".
    const onStart = vi.fn();
    const acc = new StreamAccumulator(undefined, onStart);
    acc.push(whole("c1", "read", '{"path":"a"}'));
    acc.push(whole("c2", "grep", '{"pattern":"x"}'));
    acc.push(chunk({}, "tool_calls"));

    expect(acc.result().toolCalls).toEqual([
      { id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } },
      { id: "c2", type: "function", function: { name: "grep", arguments: '{"pattern":"x"}' } },
    ]);
    expect(onStart.mock.calls).toEqual([["read", 0], ["grep", 1]]);
  });

  it("adds a fragment with no id to the call before it", () => {
    const acc = new StreamAccumulator();
    acc.push(whole("c1", "read", '{"path":"a"}'));
    acc.push(whole("c2", "grep", '{"pat'));
    acc.push(chunk({ tool_calls: [{ function: { arguments: 'tern":"x"}' } }] }));

    const calls = acc.result().toolCalls;
    expect(calls.map((c) => c.function.arguments)).toEqual(['{"path":"a"}', '{"pattern":"x"}']);
  });

  it("keeps the fragments of one call together when each of them repeats its id", () => {
    const acc = new StreamAccumulator();
    acc.push(whole("c1", "read", '{"pa'));
    acc.push(whole("c2", "grep", '{"pat'));
    acc.push(chunk({ tool_calls: [{ id: "c1", function: { arguments: 'th":"a"}' } }] }));
    acc.push(chunk({ tool_calls: [{ id: "c2", function: { arguments: 'tern":"x"}' } }] }));

    const calls = acc.result().toolCalls;
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[0]!.function.arguments)).toEqual({ path: "a" });
    expect(JSON.parse(calls[1]!.function.arguments)).toEqual({ pattern: "x" });
  });

  it("still takes a single call that has neither index nor id", () => {
    const acc = new StreamAccumulator();
    acc.push(whole(undefined, "read", '{"pa'));
    acc.push(chunk({ tool_calls: [{ function: { arguments: 'th":"a"}' } }] }));
    expect(acc.result().toolCalls).toEqual([{ id: "call_0", type: "function", function: { name: "read", arguments: '{"path":"a"}' } }]);
  });

  it("goes by the index when there is one, whatever the ids say", () => {
    const acc = new StreamAccumulator();
    acc.push(chunk({ tool_calls: [{ index: 1, id: "b", function: { name: "grep", arguments: "{}" } }] }));
    acc.push(chunk({ tool_calls: [{ index: 0, id: "a", function: { name: "read", arguments: "{}" } }] }));
    expect(acc.result().toolCalls.map((c) => c.id)).toEqual(["a", "b"]);
  });
});

describe("a tool's name", () => {
  it("is not doubled when the server repeats it with every fragment", () => {
    const acc = new StreamAccumulator();
    acc.push(chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read", arguments: '{"pa' } }] }));
    acc.push(chunk({ tool_calls: [{ index: 0, function: { name: "read", arguments: 'th":"a"}' } }] }));
    acc.push(chunk({ tool_calls: [{ index: 0, function: { name: "read", arguments: "" } }] }));
    acc.push(chunk({}, "tool_calls"));
    expect(acc.result().toolCalls).toEqual([{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } }]);
  });
});

describe("Gemini's thought signatures", () => {
  const google = (signature: string) => ({ google: { thought_signature: signature } });

  it("are kept on the message and on each call", () => {
    const acc = new StreamAccumulator();
    acc.push(chunk({
      role: "assistant",
      thought_signature: "SIG-MSG",
      extra_content: google("SIG-MSG"),
      tool_calls: [
        { index: 0, id: "c1", type: "function", thought_signature: "SIG-A", extra_content: google("SIG-A"), function: { name: "read", arguments: '{"path":"a"}' } },
        { index: 1, id: "c2", type: "function", thought_signature: "SIG-B", extra_content: google("SIG-B"), function: { name: "grep", arguments: "{}" } },
      ],
    }));
    acc.push(chunk({}, "tool_calls"));

    const turn = acc.result();
    expect(turn.thoughtSignature).toBe("SIG-MSG");
    expect(turn.extraContent).toEqual(google("SIG-MSG"));
    expect(turn.toolCalls).toEqual([
      { id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a"}' }, thought_signature: "SIG-A", extra_content: google("SIG-A") },
      { id: "c2", type: "function", function: { name: "grep", arguments: "{}" }, thought_signature: "SIG-B", extra_content: google("SIG-B") },
    ]);
  });

  it("survive the fragments of arguments that follow them", () => {
    const acc = new StreamAccumulator();
    acc.push(chunk({ tool_calls: [{ index: 0, id: "c1", thought_signature: "SIG", extra_content: google("SIG"), function: { name: "read", arguments: '{"pa' } }] }));
    acc.push(chunk({ tool_calls: [{ index: 0, thought_signature: null, extra_content: null, function: { arguments: 'th":"a"}' } }] }));
    expect(acc.result().toolCalls[0]).toMatchObject({ thought_signature: "SIG", extra_content: google("SIG") });
  });

  it("are put together when a provider's extras come in more than one piece", () => {
    const acc = new StreamAccumulator();
    acc.push(chunk({ extra_content: { google: { thought_signature: "SIG" } } }));
    acc.push(chunk({ extra_content: { google: { thought_signature: null, grounding: { queries: ["x"] } }, other: 1 } }));
    expect(acc.result().extraContent).toEqual({ google: { thought_signature: "SIG", grounding: { queries: ["x"] } }, other: 1 });
  });

  it("add nothing to a turn from a model that has none", () => {
    const acc = new StreamAccumulator();
    acc.push(chunk({ tool_calls: [{ index: 0, id: "c1", function: { name: "read", arguments: "{}" } }] }));
    const turn = acc.result();
    expect(Object.keys(turn)).not.toContain("thoughtSignature");
    expect(Object.keys(turn)).not.toContain("extraContent");
    expect(Object.keys(turn.toolCalls[0]!)).toEqual(["id", "type", "function"]);
  });
});

describe("thinking written into the answer", () => {
  function collect(...pieces: string[]) {
    const text: string[] = [];
    const thinking: string[] = [];
    const acc = new StreamAccumulator((f) => text.push(f), undefined, (f) => thinking.push(f));
    for (const piece of pieces) acc.push(chunk({ content: piece }));
    acc.push(chunk({}, "stop"));
    return { turn: acc.result(), text: text.join(""), thinking: thinking.join("") };
  }

  it("goes where thinking goes and stays out of the answer", () => {
    const got = collect("<think>The user wants X. I should", " read a.txt first.</think>I will read a.txt.");
    expect(got.turn.content).toBe("I will read a.txt.");
    expect(got.turn.reasoning).toBe("The user wants X. I should read a.txt first.");
    // The interface is told the same, piece by piece.
    expect(got.text).toBe("I will read a.txt.");
    expect(got.thinking).toBe("The user wants X. I should read a.txt first.");
  });

  it("is found when the network cuts either tag in two", () => {
    const got = collect("<thi", "nk>plan", " it</th", "ink>\n\nDone.");
    expect(got.turn.content).toBe("Done.");
    expect(got.turn.reasoning).toBe("plan it");
    expect(got.text).toBe("Done.");
  });

  it("is left alone when the answer does not begin with it", () => {
    const answer = "Wrap it in <think>…</think> tags.";
    const got = collect("Wrap it in <think>", "…</think> tags.");
    expect(got.turn.content).toBe(answer);
    expect(got.turn.reasoning).toBeUndefined();
    expect(got.thinking).toBe("");
  });

  it("joins the thinking a model sent the proper way", () => {
    const acc = new StreamAccumulator();
    acc.push(chunk({ reasoning_content: "First. " }));
    acc.push(chunk({ content: "<think>Second.</think>Answer." }));
    expect(acc.result()).toMatchObject({ content: "Answer.", reasoning: "First. Second." });
  });

  it("hands over what it held back when the stream ends on half a tag", () => {
    expect(collect("<thi").turn.content).toBe("<thi");
    expect(collect("<think>so far</thi").turn).toMatchObject({ content: "", reasoning: "so far</thi" });
  });
});

describe("the charge in a stream", () => {
  const charged = (cost: object) => {
    const acc = new StreamAccumulator();
    acc.push({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, cost });
    return acc.result().costUsd;
  };

  it("is the dollars and the DIEM together", () => {
    expect(charged({ usd: 0.00042, diem: 0 })).toBe(0.00042);
    expect(charged({ usd: 0, diem: 0.65 })).toBe(0.65);
    expect(charged({ usd: 0.25, diem: 0.5 })).toBe(0.75);
  });

  it("is unknown when Venice gave no figure", () => {
    expect(charged({})).toBeNull();
    expect(charged({ usd: "soon" })).toBeNull();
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

  it("keeps what that error said about itself", async () => {
    const error = { message: "The model is currently overloaded.", type: "server_error", code: "model_overloaded", retry_after: 20 };
    const err = await collectStream(streamOf(sse({ error }), DONE)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VeniceHttpError);
    expect(err).toMatchObject({ midStream: true, code: "model_overloaded", type: "server_error", retryAfterMs: 20_000 });
  });

  it("accepts a finished turn whose server omitted [DONE]", async () => {
    const stream = streamOf(sse(chunk({ content: "done." }, "stop")));
    const turn = await collectStream(stream);
    expect(turn.content).toBe("done.");
    expect(turn.finishReason).toBe("stop");
  });
});

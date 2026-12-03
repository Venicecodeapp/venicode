import { describe, expect, it } from "vitest";
import type { Message } from "@bauta/venice";
import { createReplayClient, replayText } from "@bauta/venice";
import {
  compact,
  elideHugeToolResults,
  estimateTokens,
  findCutPoint,
  shouldCompact,
} from "../src/ledger.js";

function user(content: string): Message {
  return { role: "user", content };
}
function assistant(content: string): Message {
  return { role: "assistant", content };
}
function asks(name: string, id = "call_0"): Message {
  return {
    role: "assistant",
    content: "",
    tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }],
  };
}
function replies(id = "call_0"): Message {
  return { role: "tool", content: "ok", tool_call_id: id };
}

describe("estimateTokens", () => {
  it("counts content, tool call names and arguments", () => {
    const bare = estimateTokens([user("")]);
    const withText = estimateTokens([user("x".repeat(40))]);
    expect(withText - bare).toBe(10);

    const withCall = estimateTokens([
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "a", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } },
        ],
      },
    ]);
    expect(withCall).toBeGreaterThan(bare);
  });

  it("grows with the conversation", () => {
    const short = [user("hello")];
    const long = [user("hello"), assistant("hi"), user("again")];
    expect(estimateTokens(long)).toBeGreaterThan(estimateTokens(short));
  });
});

describe("shouldCompact", () => {
  const big = [user("x".repeat(4000))]; // ~1004 tokens

  it("holds off below the trigger", () => {
    expect(shouldCompact(big, { contextLimit: 8000 })).toBe(false);
  });

  it("fires once past the trigger share of the window", () => {
    expect(shouldCompact(big, { contextLimit: 1000 })).toBe(true);
  });

  it("respects a custom ratio", () => {
    expect(shouldCompact(big, { contextLimit: 2000, triggerRatio: 0.9 })).toBe(false);
    expect(shouldCompact(big, { contextLimit: 2000, triggerRatio: 0.4 })).toBe(true);
  });
});

describe("findCutPoint", () => {
  it("keeps the system prompt out of the summarised middle", () => {
    const messages: Message[] = [{ role: "system", content: "s" }, user("a"), user("b")];
    expect(findCutPoint(messages, 10)).toBe(1);
  });

  it("keeps the requested number of recent messages", () => {
    const messages = [user("a"), assistant("b"), user("c"), assistant("d")];
    expect(findCutPoint(messages, 2)).toBe(2);
  });

  it("never starts the tail on an orphaned tool reply", () => {
    // Cutting at 2 would leave `replies()` without the assistant that asked.
    const messages = [user("a"), asks("read"), replies(), assistant("done")];
    expect(findCutPoint(messages, 2)).toBe(3);
  });

  it("walks past a whole run of orphaned tool replies", () => {
    const messages = [
      user("a"),
      asks("read"),
      replies("call_0"),
      { role: "tool", content: "ok", tool_call_id: "call_1" } as Message,
      assistant("done"),
    ];
    expect(findCutPoint(messages, 3)).toBe(4);
  });

  it("may start the tail on an assistant whose replies follow it", () => {
    // Keeping the pair verbatim costs nothing and is a legal history, so the
    // cut should stay put rather than throw the exchange into the summary.
    const messages = [user("a"), assistant("b"), asks("read"), replies()];
    expect(findCutPoint(messages, 2)).toBe(2);
  });

  it("moves past a request whose replies have not been recorded yet", () => {
    const messages = [user("a"), assistant("b"), replies(), asks("read")];
    expect(findCutPoint(messages, 1)).toBe(4);
  });

  it("pulls the whole exchange into the tail rather than cut through it", () => {
    const messages = [user("a"), asks("read"), replies()];
    expect(findCutPoint(messages, 2)).toBe(1);
  });

  it("never cuts before the start", () => {
    expect(findCutPoint([user("a")], 50)).toBe(0);
  });
});

describe("compact", () => {
  const client = () => createReplayClient([replayText("FILES\nnone\nDECISIONS\nnone")]);

  it("replaces the middle with one summary and keeps the tail verbatim", async () => {
    const messages: Message[] = [
      { role: "system", content: "charter" },
      user("one"),
      assistant("two"),
      user("three"),
      assistant("four"),
      user("five"),
      assistant("six"),
    ];

    const result = await compact(messages, client(), "m", { contextLimit: 100, keepRecent: 2 });

    expect(result.summarised).toBe(3);
    expect(result.messages).toHaveLength(5);
    expect(result.messages[0]).toEqual({ role: "system", content: "charter" });
    // The task survives verbatim; the summary stands in for what came after it.
    expect(result.messages[1]).toEqual(user("one"));
    expect(result.messages[2]?.content).toContain("[Earlier in this session, summarised]");
    expect(result.messages[2]?.content).toContain("FILES");
    expect(result.messages.slice(3)).toEqual([user("five"), assistant("six")]);
  });

  it("leaves the conversation alone when there is nothing older to fold", async () => {
    const messages = [user("one"), assistant("two")];
    const result = await compact(messages, client(), "m", { contextLimit: 100, keepRecent: 8 });

    expect(result.summarised).toBe(0);
    expect(result.messages).toBe(messages);
    expect(result.after).toBe(result.before);
  });

  it("shrinks the conversation it is given", async () => {
    const messages: Message[] = [
      user("x".repeat(2000)),
      assistant("y".repeat(2000)),
      user("z".repeat(2000)),
      assistant("tail"),
    ];
    const result = await compact(messages, client(), "m", { contextLimit: 500, keepRecent: 1 });

    expect(result.after).toBeLessThan(result.before);
    expect(result.summarised).toBe(2);
  });

  it("keeps the task itself out of the summary", async () => {
    const messages: Message[] = [
      { role: "system", content: "charter" },
      user("make the test pass"),
      assistant("looking"),
      user("any luck?"),
      assistant("nearly"),
    ];
    const result = await compact(messages, client(), "m", { contextLimit: 100, keepRecent: 1 });

    expect(result.messages[1]).toEqual(user("make the test pass"));
  });

  it("folds something even when the conversation is short but enormous", async () => {
    // Six messages, one of them a huge file: the positional rule alone would
    // fold nothing and the window would overflow regardless.
    const messages: Message[] = [
      { role: "system", content: "charter" },
      user("read the file and fix it"),
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "a", type: "function", function: { name: "read", arguments: "{}" } }],
      },
      { role: "tool", content: "x".repeat(28_000), tool_call_id: "a" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "b", type: "function", function: { name: "read", arguments: "{}" } }],
      },
      { role: "tool", content: "y".repeat(400), tool_call_id: "b" },
    ];

    const result = await compact(messages, client(), "m", { contextLimit: 2000, keepRecent: 8 });

    expect(result.summarised).toBeGreaterThan(0);
    expect(result.after).toBeLessThan(result.before);
    expect(result.messages[1]).toEqual(user("read the file and fix it"));
    // Whatever survived must still be a legal history.
    expect(result.messages.filter((m) => m.role === "tool").every((m) => m.tool_call_id)).toBe(true);
  });

  it("produces a compacted history that never orphans a tool exchange", async () => {
    const messages: Message[] = [
      user("start"),
      asks("read"),
      replies(),
      assistant("done"),
      user("next"),
    ];
    const result = await compact(messages, client(), "m", { contextLimit: 100, keepRecent: 3 });

    const roles = result.messages.map((m) => m.role);
    expect(roles).not.toContain("tool");
    expect(result.messages.at(-1)).toEqual(user("next"));
  });
});

describe("elideHugeToolResults", () => {
  const huge = (size: number): Message => ({
    role: "tool",
    content: "x".repeat(size),
    tool_call_id: "a",
  });

  it("cuts a tool result that alone would fill half the window", () => {
    const { messages, elided } = elideHugeToolResults([huge(40_000)], 2000);
    expect(elided).toBe(1);
    expect(estimateTokens(messages)).toBeLessThan(estimateTokens([huge(40_000)]));
  });

  it("says how much went and how to get it back", () => {
    const { messages } = elideHugeToolResults([huge(40_000)], 2000);
    expect(messages[0]?.content).toContain("dropped by the ledger");
    expect(messages[0]?.content).toContain("offset and limit");
  });

  it("keeps the beginning of the output, which is the useful part", () => {
    const content = `line one\n${"filler\n".repeat(20_000)}`;
    const { messages } = elideHugeToolResults(
      [{ role: "tool", content, tool_call_id: "a" }],
      2000,
    );
    expect(messages[0]?.content?.startsWith("line one")).toBe(true);
  });

  it("leaves ordinary results and other roles alone", () => {
    const messages: Message[] = [user("hi"), huge(200), assistant("ok")];
    const { messages: out, elided } = elideHugeToolResults(messages, 2000);
    expect(elided).toBe(0);
    expect(out).toEqual(messages);
  });

  it("does not touch a long assistant message, only tool output", () => {
    const long: Message = { role: "assistant", content: "x".repeat(40_000) };
    expect(elideHugeToolResults([long], 2000).elided).toBe(0);
  });
});

describe("compact with an oversized tool result", () => {
  const client = () => createReplayClient([replayText("SUMMARY")]);

  const call = (id: string): Message => ({
    role: "assistant",
    content: "",
    tool_calls: [{ id, type: "function", function: { name: "read", arguments: "{}" } }],
  });

  it("trims a huge result that the cut has to keep", async () => {
    // The oversized read is the most recent exchange, so no positional rule
    // can summarise it away: it has to be trimmed where it sits.
    const messages: Message[] = [
      { role: "system", content: "charter" },
      user("fix it"),
      call("a"),
      { role: "tool", content: "small", tool_call_id: "a" },
      call("b"),
      { role: "tool", content: "x".repeat(40_000), tool_call_id: "b" },
    ];

    const result = await compact(messages, client(), "m", { contextLimit: 2000, keepRecent: 8 });

    expect(result.elided).toBe(1);
    expect(result.after).toBeLessThan(result.before);
  });

  it("prefers summarising it away when it is old enough", async () => {
    const messages: Message[] = [
      { role: "system", content: "charter" },
      user("fix it"),
      call("a"),
      { role: "tool", content: "x".repeat(40_000), tool_call_id: "a" },
    ];

    const result = await compact(messages, client(), "m", { contextLimit: 2000, keepRecent: 8 });

    expect(result.summarised).toBeGreaterThan(0);
    expect(result.elided).toBe(0);
    expect(result.after).toBeLessThan(result.before);
  });
});

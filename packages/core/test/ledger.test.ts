import { describe, expect, it } from "vitest";
import type { Message } from "@venicode/venice";
import { createReplayClient, replayText } from "@venicode/venice";
import {
  compact,
  elideHugeToolResults,
  estimateTokens,
  findCutPoint,
  shouldCompact,
  SUMMARY_MARK,
} from "../src/ledger.js";
import { addNote } from "../src/notes.js";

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

  it("keeps a whole batch of parallel results rather than leave no tail", () => {
    // Eight reads at once: the last eight messages are all tool replies, so
    // walking forward would run off the end and fold away what was just read.
    const batch = Array.from({ length: 8 }, (_, i) => replies(`call_${i}`));
    const messages = [user("a"), assistant("b"), asks("read"), ...batch];
    expect(findCutPoint(messages, 8)).toBe(2);
  });
});

describe("compact on long and resumed sessions", () => {
  it("summarises in pieces so no request is bigger than the window", async () => {
    // A resumed ridotto ten times the window: one summary request holding all
    // of it would be refused by the provider, and the session could never
    // continue.
    const middle: Message[] = [];
    for (let i = 0; i < 40; i++) {
      middle.push(user(`step ${i} ${"q".repeat(3_000)}`), assistant(`ok ${i} ${"a".repeat(3_000)}`));
    }
    const messages: Message[] = [{ role: "system", content: "s" }, user("the task"), ...middle, user("latest"), assistant("tail")];

    const sizes: number[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sizes.push(String(init.body).length);
      return new Response(replayText("S"), { status: 200 });
    }) as unknown as typeof fetch;
    const { VeniceClient } = await import("@venicode/venice");
    const client = new VeniceClient({ apiKey: "t", fetchImpl });

    const result = await compact(messages, client, "m", { contextLimit: 16_000, keepRecent: 2 });

    expect(sizes.length).toBeGreaterThan(1);
    // Every request fits in the window (4 chars a token, with room to spare).
    for (const size of sizes) expect(size / 4).toBeLessThan(16_000);
    expect(result.summarised).toBe(80);
  });

  it("carries the summary so far into each next piece", async () => {
    const bodies: string[] = [];
    let n = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return new Response(replayText(`SUMMARY-${++n}`), { status: 200 });
    }) as unknown as typeof fetch;
    const { VeniceClient } = await import("@venicode/venice");
    const client = new VeniceClient({ apiKey: "t", fetchImpl });
    const big = Array.from({ length: 12 }, (_, i) => user(`m${i} ${"z".repeat(4_000)}`));

    const result = await compact([user("task"), ...big, assistant("tail")], client, "m", { contextLimit: 8_000, keepRecent: 1 });

    expect(bodies.length).toBeGreaterThan(1);
    expect(bodies[1]).toContain("SUMMARY-1");
    expect(result.messages[1]?.content).toContain(`SUMMARY-${bodies.length}`);
  });

  it("keeps the most recent request word for word, not only the first", async () => {
    // A session that has moved on to a second task: the first message is the
    // old task, and the one in hand is about to be folded into the middle.
    const messages: Message[] = [
      { role: "system", content: "s" },
      user("first task: add a README"),
      assistant("done"),
      user("now rename getUser to fetchUser everywhere, keep the old name as an alias"),
      asks("grep"),
      replies(),
      asks("read", "call_1"),
      replies("call_1"),
      assistant("editing"),
    ];
    const result = await compact(messages, createReplayClient([replayText("S")]), "m", { contextLimit: 100, keepRecent: 1 });

    const text = result.messages.map((m) => m.content ?? "").join("\n");
    expect(text).toContain("now rename getUser to fetchUser everywhere, keep the old name as an alias");
    expect(result.messages[1]).toEqual(user("first task: add a README"));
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
    // A 500-token window cannot take both 2000-character messages in one
    // summary request, so this takes two.
    const twice = createReplayClient([replayText("FILES\nnone"), replayText("FILES\nnone")]);
    const result = await compact(messages, twice, "m", { contextLimit: 500, keepRecent: 1 });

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

describe("what the user said, through more than one folding", () => {
  const client = () => createReplayClient([replayText("FILES\nnone")]);
  const fold = (messages: Message[], contextLimit = 200_000) => compact(messages, client(), "m", { contextLimit, keepRecent: 2 });
  const talk = (...said: string[]): Message[] => said.flatMap((text) => [user(text), assistant("ok")]);
  const summaryOf = (messages: Message[]): string => messages.find((m) => m.content?.startsWith(SUMMARY_MARK))!.content!;
  const RULE = "From now on:\n\n> new files go in extra/\n\nand start with // gondola";

  it("carries a rule word for word through three", async () => {
    let messages = (await fold(talk("the task", RULE, "read a.ts", "read b.ts", "read c.ts"))).messages;
    expect(summaryOf(messages)).toContain(RULE.replace(/^/gm, "> "));
    for (const next of ["write d.ts", "write e.ts"]) messages = (await fold([...messages, ...talk(next, `check ${next}`, "go on")])).messages;

    const summary = summaryOf(messages);
    expect(summary.split(RULE.replace(/^/gm, "> "))).toHaveLength(2); // once, not once for each folding
    const order = ["> From now on:", "> read a.ts", "> read c.ts", "> write d.ts", "> write e.ts"].map((text) => summary.indexOf(text));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(messages[0]!.content).toBe("the task");
  });

  it("does not repeat the newest request, and leaves venicode's own notes out", async () => {
    const { messages } = await fold([...talk("the task", addNote("read a.ts", "plan mode is on"), "read b.ts"), ...talk("last")]);
    const summary = summaryOf(messages);
    expect(summary).toContain("> read a.ts");
    expect(summary).not.toContain("plan mode is on");
    expect(summary).not.toContain("> read b.ts");
    expect(summary.endsWith("read b.ts")).toBe(true);
  });

  it("keeps a long message by its beginning, and gives up the oldest when there is too much", async () => {
    const log = `why does this fail? ${"x".repeat(5_000)}`;
    const many = Array.from({ length: 40 }, (_, i) => `request ${i} ${"y".repeat(400)}`);
    const summary = summaryOf((await fold(talk("the task", ...many, log, "newest", "last"))).messages);
    expect(summary).toContain("> why does this fail? x");
    expect(summary).toContain("> request 39 ");
    expect(summary).not.toContain("> request 0 ");
    expect(summary.length).toBeLessThan(9_000);
  });

  it("stays small in a small window", async () => {
    const many = Array.from({ length: 40 }, (_, i) => `request ${i} ${"y".repeat(100)}`);
    expect(summaryOf((await fold(talk("the task", ...many, "last"), 4_000)).messages).length).toBeLessThan(1_200);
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
      call("b"),
      { role: "tool", content: "small", tool_call_id: "b" },
      assistant("done"),
    ];

    const result = await compact(messages, client(), "m", { contextLimit: 2000, keepRecent: 8 });

    expect(result.summarised).toBeGreaterThan(0);
    expect(result.elided).toBe(0);
    expect(result.after).toBeLessThan(result.before);
  });
});

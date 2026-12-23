import React from "react";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import type { AgentEvent } from "@venicode/core";
import { App, Markdown } from "../src/tui/App.js";
import { append, initialState, lastRows, reduce, settle, showChange, statusIcon, type TuiState } from "../src/tui/render.js";
import { startTui } from "../src/tui/run.js";
import { inline, segment } from "../src/tui/markdown.js";
import { emptyInput } from "../src/tui/input.js";

function fold(events: AgentEvent[]): TuiState {
  return events.reduce(reduce, initialState);
}

describe("tui state", () => {
  it("accumulates streamed text", () => {
    const state = fold([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
    ]);
    expect(state.streaming).toBe("Hello");
  });

  it("settles the text above a tool line when a tool starts", () => {
    const state = fold([
      { type: "text", text: "Let me look.\n" },
      { type: "tool-start", name: "read", target: "a.ts", input: {} },
    ]);
    expect(state.streaming).toBe("");
    expect(state.done).toEqual([
      { kind: "text", text: "Let me look." },
      { kind: "tool", name: "read", target: "a.ts", status: "running" },
    ]);
  });

  it("closes the matching tool line when it ends", () => {
    const state = fold([
      { type: "tool-start", name: "read", target: "a.ts", input: {} },
      { type: "tool-end", name: "read", target: "a.ts", ok: true, result: "contents" },
    ]);
    expect(state.done[0]).toMatchObject({ kind: "tool", status: "ok" });
  });

  it("shows the first line of an error on a failed tool", () => {
    const state = fold([
      { type: "tool-start", name: "edit", target: "a.ts", input: {} },
      { type: "tool-end", name: "edit", target: "a.ts", ok: false, result: "Error: no match\nHint: read it first" },
    ]);
    expect(state.done[0]).toMatchObject({ status: "failed", detail: "Error: no match" });
  });

  it("marks a denied call as denied, not merely failed", () => {
    const state = fold([
      { type: "tool-start", name: "bash", target: "rm -rf /", input: {} },
      { type: "permission", name: "bash", target: "rm -rf /", decision: "deny" },
      { type: "tool-end", name: "bash", target: "rm -rf /", ok: false, result: "denied" },
    ]);
    expect(state.done[0]).toMatchObject({ status: "denied" });
  });

  it("closes the right line when two tools of the same name overlap", () => {
    const state = fold([
      { type: "tool-start", name: "read", target: "a.ts", input: {} },
      { type: "tool-start", name: "read", target: "b.ts", input: {} },
      { type: "tool-end", name: "read", target: "b.ts", ok: true, result: "b" },
    ]);
    // The most recent still-running line is the one that closed.
    expect(state.done[0]).toMatchObject({ target: "a.ts", status: "running" });
    expect(state.done[1]).toMatchObject({ target: "b.ts", status: "ok" });
  });

  it("notes a compaction in the scrollback", () => {
    const state = fold([{ type: "ledger", before: 9000, after: 2000, summarised: 12, elided: 0 }]);
    expect(state.ledger).toEqual({ before: 9000, after: 2000, summarised: 12 });
    expect(state.done[0]).toMatchObject({ kind: "note" });
    expect((state.done[0] as { text: string }).text).toContain("12");
  });

  it("says when an oversized tool result was trimmed", () => {
    const state = fold([{ type: "ledger", before: 9000, after: 2000, summarised: 0, elided: 1 }]);
    const text = (state.done[0] as { text: string }).text;
    expect(text).toContain("trimmed 1 oversized tool result");
    expect(text).not.toContain("folded");
  });

  it("flushes unfinished text when the run ends", () => {
    const state = fold([
      { type: "text", text: "All done." },
      { type: "done", reason: "stop" },
    ]);
    expect(state.streaming).toBe("");
    expect(state.done).toEqual([{ kind: "text", text: "All done." }]);
    expect(state.finished).toBe("stop");
  });

  it("tracks the turn counter", () => {
    expect(fold([{ type: "turn", n: 3 }]).turns).toBe(3);
  });

  it("lists what a helper looked at, each thing once, under the call that sent it", () => {
    const looks: AgentEvent[] = ["a.ts", "b.ts", "a.ts"].map((target) => ({ type: "helper", question: "Where?", name: "read", target }));
    const start: AgentEvent[] = [
      { type: "tool-start", name: "explore", target: "Where?", input: {} },
      { type: "tool-start", name: "explore", target: "Other?", input: {} },
      ...looks,
    ];
    expect(fold(start).done).toMatchObject([{ target: "Where?", looked: ["read a.ts", "read b.ts"] }, { target: "Other?" }]);
    expect(fold(start).done[1]).not.toHaveProperty("looked");
  });

  it("says why a run stopped before the model was done", () => {
    for (const reason of ["max-turns", "cut-off", "filtered", "aborted"] as const) {
      expect(fold([{ type: "text", text: "Half" }, { type: "done", reason }]).done).toMatchObject([{ kind: "text" }, { kind: "warning" }]);
    }
    expect(fold([{ type: "text", text: "All" }, { type: "done", reason: "stop" }]).done).toHaveLength(1);
  });

  it("gives every status a distinct icon", () => {
    const icons = (["running", "ok", "failed", "denied"] as const).map(statusIcon);
    expect(new Set(icons).size).toBe(4);
  });
});

describe("tui rendering", () => {
  const base = {
    tier: "sealed" as const,
    model: "glm-5-3-flash",
    pending: null,
    onAnswer: () => {},
    interrupting: false,
  };

  it("shows the mask badge, model and turn in the status line", () => {
    const state = { ...initialState, turns: 4 };
    const { lastFrame } = render(<App {...base} state={state} />);
    const frame = lastFrame() ?? "";

    expect(frame).toContain("glm-5-3-flash");
    expect(frame).toContain("turn 4");
    expect(frame).toContain("●"); // the sealed badge
  });

  it("prints finished tool lines and the text still arriving", () => {
    const state = fold([
      { type: "tool-start", name: "read", target: "src/a.ts", input: {} },
      { type: "tool-end", name: "read", target: "src/a.ts", ok: true, result: "x" },
      { type: "text", text: "Reading it now" },
    ]);
    const { lastFrame } = render(<App {...base} state={state} />);
    const frame = lastFrame() ?? "";

    expect(frame).toContain("read");
    expect(frame).toContain("src/a.ts");
    expect(frame).toContain("Reading it now");
  });

  const preview = {
    title: "edit src/a.ts",
    body: "",
    diff: [
      { kind: "del" as const, text: "const x = 1;" },
      { kind: "add" as const, text: "const x = 2;" },
    ],
    stats: { added: 1, removed: 1 },
  };

  it("shows the unmask prompt under the diff when approval is pending", () => {
    const { lastFrame } = render(
      <App {...base} state={showChange(initialState, preview)} pending={{ tool: "edit", target: "src/a.ts", input: {}, preview }} />,
    );
    const frame = lastFrame() ?? "";

    expect(frame).toContain("unmask");
    expect(frame).toContain("-const x = 1;");
    expect(frame).toContain("+const x = 2;");
    expect(frame.indexOf("+const x = 2;")).toBeLessThan(frame.indexOf("[y]es"));
  });

  it("answers the prompt from the keyboard", async () => {
    const answers: string[] = [];
    const { stdin } = render(
      <App
        {...base}
        state={initialState}
        onAnswer={(a) => answers.push(a)}
        pending={{ tool: "write", target: "a.ts", input: {}, preview }}
      />,
    );

    stdin.write("y");
    await new Promise((r) => setTimeout(r, 20));
    expect(answers).toEqual(["yes"]);
  });

  it("says when it is interrupting", () => {
    const { lastFrame } = render(<App {...base} state={initialState} interrupting />);
    expect(lastFrame()).toContain("Interrupting");
  });
});

describe("markdown", () => {
  it("separates fenced code from prose", () => {
    const parts = segment("Here:\n```ts\nconst x = 1;\n```\nDone.");
    expect(parts.map((p) => p.kind)).toEqual(["text", "code", "text"]);
    expect(parts[1]).toMatchObject({ lang: "ts", text: "const x = 1;", open: false });
  });

  it("treats a fence that has not closed yet as code, not an error", () => {
    const parts = segment("Writing:\n```js\nconst a =");
    expect(parts[1]).toMatchObject({ kind: "code", open: true });
  });

  it("leaves plain prose as one piece", () => {
    expect(segment("just a sentence")).toEqual([{ kind: "text", text: "just a sentence" }]);
  });

  it("splits inline code out of a line", () => {
    expect(inline("run `npm test` now")).toEqual([
      { text: "run ", code: false },
      { text: "npm test", code: true },
      { text: " now", code: false },
    ]);
  });

  it("leaves an unmatched backtick alone", () => {
    expect(inline("a ` b")).toEqual([{ text: "a ` b", code: false }]);
  });

  it("renders a code block to the screen", () => {
    const { lastFrame } = render(<Markdown text={"Try:\n```sh\npnpm test\n```"} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Try:");
    expect(frame).toContain("pnpm test");
    expect(frame).toContain("sh");
  });
});

describe("status bar", () => {
  const base = {
    tier: "sealed" as const,
    model: "glm-5-3-flash",
    pending: null,
    onAnswer: () => {},
    interrupting: false,
  };

  it("shows how full the ledger is, the token count and the version", () => {
    const { lastFrame } = render(
      <App
        {...base}
        state={{ ...initialState, turns: 2 }}
        contextLimit={32_000}
        wireTokens={12_400}
        version="0.1.0"
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("ledger 39%");
    expect(frame).toContain("12.4k tok");
    expect(frame).toContain("v0.1.0");
  });

  it("leaves the ledger out when the window is unknown", () => {
    const { lastFrame } = render(<App {...base} state={initialState} wireTokens={300} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("300 tok");
    expect(frame).not.toContain("ledger");
  });
});

describe("interactive prompt", () => {
  const base = {
    tier: "private" as const,
    model: "m",
    pending: null,
    onAnswer: () => {},
    interrupting: false,
  };

  it("shows the input box with what has been typed", () => {
    const { lastFrame } = render(
      <App
        {...base}
        state={initialState}
        input={{ ...emptyInput, value: "fix the test", cursor: 12 }}
        onKey={() => {}}
      />,
    );
    expect(lastFrame()).toContain("fix the test");
  });

  it("invites a task when the box is empty", () => {
    const { lastFrame } = render(
      <App {...base} state={initialState} input={emptyInput} onKey={() => {}} />,
    );
    expect(lastFrame()).toContain("/help");
  });

  it("stops taking keys while the agent is working", async () => {
    const keys: string[] = [];
    const { stdin } = render(
      <App {...base} state={initialState} input={emptyInput} onKey={(k) => keys.push(k)} busy />,
    );
    stdin.write("x");
    await new Promise((r) => setTimeout(r, 20));
    expect(keys).toEqual([]);
  });

  it("reports Ctrl-C to the session rather than swallowing it", async () => {
    let interrupts = 0;
    const { stdin } = render(
      <App {...base} state={initialState} onInterrupt={() => interrupts++} />,
    );
    stdin.write("\u0003");
    await new Promise((r) => setTimeout(r, 20));
    expect(interrupts).toBe(1);
  });

  it("echoes what the user asked for into the scrollback", () => {
    const state = append(initialState, { kind: "user", text: "make it faster" });
    const { lastFrame } = render(<App {...base} state={state} />);
    expect(lastFrame()).toContain("make it faster");
  });

  it("prints a warning line when the privacy tier is lowered", () => {
    const state = append(initialState, { kind: "warning", text: "Privacy tier lowered: tee → open." });
    const { lastFrame } = render(<App {...base} state={state} />);
    expect(lastFrame()).toContain("Privacy tier lowered");
  });
});

describe("parallel tool calls", () => {
  it("marks the call that finished, not the last one with the same name", () => {
    const state = fold([
      { type: "tool-start", name: "read", target: "a.ts", input: {} },
      { type: "tool-start", name: "read", target: "b.ts", input: {} },
      { type: "tool-end", name: "read", target: "a.ts", ok: false, result: "Error: no such file" },
    ]);
    const tools = state.done.filter((l) => l.kind === "tool") as Array<{ target: string; status: string }>;
    expect(tools.find((t) => t.target === "a.ts")?.status).toBe("failed");
    expect(tools.find((t) => t.target === "b.ts")?.status).toBe("running");
  });
});

/** What really reaches the terminal, not what the last frame looks like. */
describe("the scrollback", () => {
  function terminal() {
    let written = "";
    const stdout = Object.assign(new EventEmitter(), {
      columns: 100, rows: 30, isTTY: true,
      write: (chunk: string, ...rest: unknown[]) => {
        written += chunk;
        const flushed = rest.at(-1);
        if (typeof flushed === "function") flushed();
        return true;
      },
    });
    const stdin = Object.assign(new EventEmitter(), {
      isTTY: true, setRawMode() {}, setEncoding() {}, resume() {}, pause() {}, ref() {}, unref() {}, read: () => null,
    });
    const tui = startTui({ tier: "private", model: "m", render: { stdout, stdin, patchConsole: false } as never });
    const count = (text: string) => written.split(text).length - 1;
    return { tui, count };
  }

  it("gets every line once, however many events follow it", async () => {
    const { tui, count } = terminal();
    tui.say({ kind: "user", text: "FIRST-LINE" });
    tui.onEvent({ type: "tool-start", name: "read", target: "TARGET.ts", input: {} });
    tui.onEvent({ type: "tool-end", name: "read", target: "TARGET.ts", ok: true, result: "" });
    for (let i = 0; i < 40; i++) {
      tui.onEvent({ type: "text", text: `word${i} ` });
      if (i % 10 === 0) await new Promise((r) => setTimeout(r, 20));
    }
    tui.onEvent({ type: "done", reason: "stop" });
    await tui.stop();
    expect(count("FIRST-LINE")).toBe(1);
    expect(count("✓ ")).toBe(1);
  });

  it("holds a running tool back until its result is known", () => {
    const running = fold([
      { type: "tool-start", name: "read", target: "a.ts", input: {} },
      { type: "tool-start", name: "read", target: "b.ts", input: {} },
      { type: "tool-end", name: "read", target: "b.ts", ok: true, result: "" },
    ]);
    expect(settle(running.done).settled).toEqual([]);
    const after = reduce(running, { type: "tool-end", name: "read", target: "a.ts", ok: true, result: "" });
    expect(settle(after.done)).toMatchObject({ settled: [{ target: "a.ts" }, { target: "b.ts" }], live: [] });
  });

  it("never leaves a tool running after the run is over", () => {
    const state = fold([
      { type: "tool-start", name: "bash", target: "sleep 9", input: {} },
      { type: "done", reason: "aborted" },
    ]);
    expect(state.done[0]).toMatchObject({ status: "failed" });
  });

  it("shows only as much of a long answer as fits while it is arriving", () => {
    const text = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
    expect(lastRows(text, 3, 80)).toBe("line 47\nline 48\nline 49");
    expect(lastRows("short", 3, 80)).toBe("short");
    expect(lastRows(`${"x".repeat(300)}\nend`, 3, 80)).toBe("end");
    expect(lastRows("x".repeat(900), 3, 80)).toHaveLength(900); // one line is never cut in half
  });
});

describe("trouble on the line", () => {
  it("takes back the half that arrived, and says so", () => {
    const state = fold([
      { type: "text", text: "The answ" },
      { type: "retry", attempt: 1, of: 4, delayMs: 2000, reason: "the answer was cut off" },
      { type: "text", text: "The answer is 4." },
      { type: "done", reason: "stop" },
    ]);
    expect(state.done).toEqual([
      { kind: "note", text: "the answer was cut off; trying again in 2 s (1 of 4)" },
      { kind: "text", text: "The answer is 4." },
    ]);
  });
});

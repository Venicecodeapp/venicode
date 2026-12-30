import { describe, expect, it } from "vitest";
import { Charter, DEFAULT_CHARTER } from "@venicode/core";
import type { Message } from "@venicode/venice";
import { parseModels } from "@venicode/venice";
import { describeModels } from "../src/models.js";
import { COMMANDS, isCommand, runCommand, type CommandContext } from "../src/commands.js";

function context(over: Partial<CommandContext> = {}): CommandContext {
  return {
    charter: new Charter(),
    daybook: null,
    messages: [],
    wireTokens: 0,
    compacted: false,
    costUsd: null,
    balanceUsd: null,
    contextLimit: null,
    compactAt: 200_000,
    model: "glm-5-3-flash",
    tier: "private",
    version: "0.1.0",
    cwd: "/work",
    effort: null,
    efforts: [],
    plan: false,
    attached: [],
    own: [],
    maxCostUsd: null,
    ...over,
  };
}

describe("isCommand", () => {
  it("recognises a slash command, leading spaces and all", () => {
    expect(isCommand("/help")).toBe(true);
    expect(isCommand("  /ledger")).toBe(true);
    expect(isCommand("fix the test")).toBe(false);
    expect(isCommand("what does /etc/hosts say?")).toBe(false);
    expect(isCommand("/Users/me/app.ts does not build")).toBe(false);
  });
});

describe("the user's own commands", () => {
  const own = [
    { name: "/review", about: "Read the diff", text: "Review $ARGUMENTS.", source: "user" as const },
    { name: "/ship", about: "Release it", text: "Ship.", source: "project" as const },
    { name: "/exit", about: "Not this one", text: "Do not leave.", source: "project" as const },
  ];

  it("say their text, and cannot take the place of a built-in one", () => {
    expect(runCommand("/review the last commit", context({ own }))).toEqual({ say: "Review the last commit." });
    expect(runCommand("/exit", context({ own }))).toEqual({ exit: true });
    expect(runCommand("/revieww", context({ own }))).toEqual({ unknown: "/revieww" });
  });

  it("are listed in /help, with where they come from", () => {
    const text = runCommand("/help", context({ own })).text!;
    expect(text).toMatch(/\/review +Read the diff$/m);
    expect(text).toMatch(/\/ship +Release it {2}\(this project's\)$/m);
    expect(text).not.toContain("Not this one");
    expect(runCommand("/help", context()).text).not.toContain("Your own");
  });
});

describe("/help and the keys", () => {
  it("says what the keys at an approval do, and how to search and to name a file", () => {
    const text = runCommand("/help", context()).text ?? "";
    expect(text).toContain("a always, for this session");
    expect(text).toContain("A always, from now on, in this project");
    expect(text).toContain("Ctrl-R");
    expect(text).toContain("@ then Tab");
  });
});

describe("/help", () => {
  it("lists every command it implements", () => {
    const text = runCommand("/help", context()).text ?? "";
    for (const [usage] of COMMANDS) {
      expect(text).toContain(usage.split(" ")[0]);
    }
  });
});

describe("/charter", () => {
  it("shows the rules and says hard denials cannot be removed", () => {
    const text = runCommand("/charter", context()).text ?? "";
    expect(text).toContain("read");
    expect(text).toContain(String(DEFAULT_CHARTER.denyAlways.length));
    expect(text).toContain("cannot be removed");
  });
});

describe("/ledger", () => {
  const messages: Message[] = [
    { role: "user", content: "x".repeat(400) },
    { role: "assistant", content: "y".repeat(400) },
  ];

  it("reports what is recorded against what is being sent", () => {
    const text =
      runCommand("/ledger", context({ messages, wireTokens: 50, contextLimit: 8000 })).text ?? "";
    expect(text).toContain("2 messages");
    expect(text).toContain("8,000");
    expect(text).toContain("%");
  });

  it("says plainly when there is no window to compact against", () => {
    const text = runCommand("/ledger", context({ messages, compactAt: Infinity })).text ?? "";
    expect(text).toContain("unknown");
  });

  it("says at which size older turns are folded", () => {
    const at = (contextLimit: number | null, compactAt: number) =>
      runCommand("/ledger", context({ messages, contextLimit, compactAt })).text ?? "";
    expect(at(8000, 200_000)).toContain("folded at about 6,000 tokens: 75% of the window");
    expect(at(1_000_000, 200_000)).toContain("folded at about 200,000 tokens");
    expect(at(1_000_000, 200_000)).toContain("--compact-at");
    expect(at(1_000_000, Infinity)).toContain("folded at about 750,000 tokens: 75% of the window");
    expect(at(null, 200_000)).toContain("folded at about 200,000 tokens");
    expect(at(null, Infinity)).toContain("nothing is being compacted");
  });

  it("mentions the summary once older turns are in one", () => {
    const text =
      runCommand("/ledger", context({ messages, wireTokens: 10, contextLimit: 8000, compacted: true })).text ?? "";
    expect(text).toContain("folded into a summary");
  });
});

describe("/plan and /go", () => {
  it("turn plan mode on, off, and into work", () => {
    expect(runCommand("/plan", context())).toMatchObject({ setPlan: true });
    expect(runCommand("/plan", context({ plan: true }))).toMatchObject({ setPlan: false });
    expect(runCommand("/go", context({ plan: true }))).toEqual({ go: true });
  });

  it("do not start work when there is no plan", () => {
    expect(runCommand("/go", context()).go).toBeUndefined();
  });
});

describe("/image", () => {
  it("takes a path with spaces, lists what waits, and drops it", () => {
    expect(runCommand("/image my shot.png", context())).toEqual({ attach: "my shot.png" });
    expect(runCommand("/image", context({ attached: ["a.png", "b.png"] })).text).toContain("a.png, b.png");
    expect(runCommand("/image clear", context({ attached: ["a.png"] }))).toMatchObject({ detach: true });
  });
});

describe("/cost", () => {
  it("shows cents and fractions of them, and the balance when it is known", () => {
    expect(runCommand("/cost", context({ costUsd: 0.0123 })).text).toBe("This session: $0.0123");
    expect(runCommand("/cost", context({ costUsd: 1.5, balanceUsd: 8 })).text).toBe(
      "This session: $1.50\nVenice balance before the last request: $8.00",
    );
  });

  it("does not call an unknown cost zero", () => {
    expect(runCommand("/cost", context()).text).not.toContain("$");
  });
});

describe("/budget", () => {
  it("shows, sets and lifts the limit, and says when it is already passed", () => {
    expect(runCommand("/budget", context()).text).toContain("no spending limit");
    expect(runCommand("/budget", context({ maxCostUsd: 2 })).text).toContain("$2.00");
    expect(runCommand("/budget 2.50", context())).toMatchObject({ setBudget: 2.5 });
    expect(runCommand("/budget $3", context())).toMatchObject({ setBudget: 3 });
    expect(runCommand("/budget off", context({ maxCostUsd: 2 }))).toMatchObject({ setBudget: null });
    expect(runCommand("/budget 1", context({ costUsd: 1.2 })).text).toContain("already cost $1.20");
    for (const bad of ["/budget x", "/budget 0", "/budget -1"]) {
      const result = runCommand(bad, context());
      expect(result.setBudget).toBeUndefined();
      expect(result.text).toContain("US dollars");
    }
    expect(runCommand("/cost", context({ costUsd: 0.5, maxCostUsd: 2 })).text).toContain("Its limit: $2.00");
  });
});

describe("/init, /compact and /export", () => {
  it("ask for the project's instructions without printing the whole request", () => {
    const result = runCommand("/init", context());
    expect(result.say).toContain("VENICODE.md");
    expect(result.shown).toBe("/init");
  });

  it("hand over to the session, with the file name when one is given", () => {
    expect(runCommand("/compact", context())).toEqual({ compact: true });
    expect(runCommand("/export", context())).toEqual({ exportTo: "" });
    expect(runCommand("/export notes/today.md", context())).toEqual({ exportTo: "notes/today.md" });
  });
});

describe("/model", () => {
  it("reports the model when given no argument", () => {
    expect(runCommand("/model", context()).text).toContain("glm-5-3-flash");
  });

  it("asks for a change when given one", () => {
    expect(runCommand("/model kimi-k2-6", context()).setModel).toBe("kimi-k2-6");
  });
});

describe("/privacy", () => {
  it("reports the tier when given no argument", () => {
    expect(runCommand("/privacy", context()).text).toContain("private");
  });

  it("asks for a change to a real tier", () => {
    expect(runCommand("/privacy sealed", context()).setTier).toBe("sealed");
  });

  it("refuses a tier that does not exist, and names the real ones", () => {
    const result = runCommand("/privacy maximum", context());
    expect(result.setTier).toBeUndefined();
    expect(result.text).toContain("sealed");
  });
});

describe("/resume", () => {
  it("asks for the list of sessions, and still says how to reopen this one", () => {
    const daybook = { id: "20261203-abc", messages: [], info: { turns: 0 } } as never;
    const result = runCommand("/resume", context({ daybook }));
    expect(result.resume).toBe("");
    expect(result.text).toContain("venicode --resume 20261203-abc");
  });

  it("names the session to carry on when it is given one", () => {
    expect(runCommand("/resume 20261203-abc", context()).resume).toBe("20261203-abc");
  });

  it("says so when nothing is being recorded", () => {
    expect(runCommand("/resume", context()).text).toContain("No session");
  });
});

describe("/rename, /fork and /rewind", () => {
  const daybook = { id: "20261203-abc", messages: [], info: { turns: 0 } } as never;

  it("names the session, and takes the name away when given none", () => {
    expect(runCommand("/rename Login work", context({ daybook }))).toEqual({ rename: "Login work" });
    expect(runCommand("/rename", context({ daybook }))).toEqual({ rename: "" });
  });

  it("asks for a copy, and for the list of messages to go back to", () => {
    expect(runCommand("/fork", context({ daybook }))).toEqual({ fork: true });
    expect(runCommand("/rewind", context({ daybook }))).toEqual({ rewind: true });
  });

  it("do nothing before there is a session, and say why", () => {
    for (const command of ["/rename x", "/fork", "/rewind"]) {
      const result = runCommand(command, context());
      expect(Object.keys(result), command).toEqual(["text"]);
      expect(result.text, command).toMatch(/yet/);
    }
  });
});

describe("/clear and /exit", () => {
  it("clears the conversation but promises the daybook is untouched", () => {
    const result = runCommand("/clear", context());
    expect(result.clear).toBe(true);
    expect(result.text).toContain("untouched");
  });

  it("exits", () => {
    expect(runCommand("/exit", context()).exit).toBe(true);
    expect(runCommand("/quit", context()).exit).toBe(true);
  });
});

describe("unknown commands", () => {
  it("names what it did not understand instead of guessing", () => {
    const result = runCommand("/deploy", context());
    expect(result.unknown).toBe("/deploy");
    expect(result.text).toBeUndefined();
  });
});

describe("/effort", () => {
  const opus = { model: "claude-opus-5-6", efforts: ["low", "medium", "high"] };

  it("shows, changes and resets how hard the model thinks", () => {
    expect(runCommand("/effort", context(opus)).text).toContain("low, medium, high");
    expect(runCommand("/effort high", context(opus)).setEffort).toBe("high");
    expect(runCommand("/effort default", context({ ...opus, effort: "high" })).setEffort).toBeNull();
    expect(runCommand("/effort", context(opus)).text).toContain("effort: high (default)");
    expect(runCommand("/effort", context({ ...opus, efforts: ["none", "max"] })).text).toContain("effort: the model's own (default)");
  });

  it("refuses a level the model does not have", () => {
    const wrong = runCommand("/effort huge", context(opus));
    expect(wrong.setEffort).toBeUndefined();
    expect(wrong.text).toContain("Pick one of");
    expect(runCommand("/effort high", context()).text).toContain("no effort setting");
  });
});

describe("the list of models", () => {
  const model = (id: string, privacy: string, output: number, over: object = {}) => ({
    id,
    model_spec: {
      privacy, availableContextTokens: 1_000_000, pricing: { input: { usd: 1 }, output: { usd: output } }, ...over,
      capabilities: { supportsFunctionCalling: true, optimizedForCode: true, supportsReasoningEffort: true, reasoningEffortOptions: ["low", "high"] },
    },
  });
  const models = parseModels({
    data: [
      model("cheap", "private", 1), model("strong", "private", 9), model("default", "private", 2, { traits: ["default_code"] }),
      model("claude-opus-5-6", "anonymized", 20), model("leaving", "private", 5, { offline: true }),
    ],
  });

  it("puts Venice's pick first, then the dearest, and says which fall short of the tier", () => {
    const text = describeModels(models, "private", { current: "strong" });
    const at = (id: string) => text.indexOf(id);
    expect(at("default")).toBeLessThan(at("strong"));
    expect(at("strong")).toBeLessThan(at("cheap"));
    expect(at("cheap")).toBeLessThan(at('Not at "private"'));
    expect(at('Not at "private"')).toBeLessThan(at("claude-opus-5-6"));
    expect(text).toMatch(/› strong +◐ private +1M +\$1 \/ \$9 +effort low\|high/);
    expect(text).toMatch(/claude-opus-5-6 +○ open/);
    expect(text).not.toContain("leaving");
  });

  it("can be kept to a screen", () => {
    const text = describeModels(models, "private", { most: 1 });
    expect(text).not.toContain("cheap");
    expect(text).toContain("2 more");
  });
});

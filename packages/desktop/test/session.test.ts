import { realpathSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daybook } from "@venicode/core";
import { replayText, replayToolCalls } from "@venicode/venice";
import { homedir } from "node:os";
import { readFile } from "node:fs/promises";
import { DesktopSession, asDecision, savedRuleNotice } from "../src/main/session.js";
import { fakeWindow } from "./helpers.js";

vi.mock("electron", () => ({ dialog: {} }));

let replies: string[];
let requests: string[];
let bodies: any[];

beforeEach(() => {
  replies = [];
  requests = [];
  bodies = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    requests.push(String(url));
    if (typeof init?.body === "string") bodies.push(JSON.parse(init.body));
    if (String(url).includes("/models")) {
      return Response.json({
        data: [{ id: "m", model_spec: { privacy: "private", capabilities: { supportsFunctionCalling: true, supportsTeeAttestation: true, supportsReasoningEffort: true, reasoningEffortOptions: ["low", "high"] } } }],
      });
    }
    return new Response(replies.shift(), { headers: { "content-type": "text/event-stream" } });
  });
});
afterEach(() => vi.unstubAllGlobals());

const project = () => mkdtemp(join(tmpdir(), "venicode-desktop-"));
const start = { task: "go", model: "m", apiKey: "k", demo: false } as const;

describe("continuing a session on the desktop", () => {
  it("is refused at a weaker tier than it was recorded at, before anything is sent", async () => {
    const cwd = await project();
    const { id } = await Daybook.create(cwd, { cwd, model: "m", tier: "tee", task: "t" });
    const session = new DesktopSession(fakeWindow().window);

    const result = await session.start({ ...start, cwd, tier: "private", resumeId: id });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("weaker tier");
    expect(requests).toEqual([]);
    expect(session.isRunning).toBe(false);
  });

  it("at a stronger tier is allowed, and is remembered", async () => {
    const cwd = await project();
    const { id } = await Daybook.create(cwd, { cwd, model: "m", tier: "private", task: "t" });
    const { window, next } = fakeWindow();
    replies = [replayText("done")];
    const finished = next("agent:finished");
    expect((await new DesktopSession(window).start({ ...start, cwd, tier: "tee", resumeId: id })).ok).toBe(true);
    await finished;
    expect((await Daybook.open(cwd, id)).info.tier).toBe("tee");
  });

  it('"always this session" still holds for the next message, not for another session', async () => {
    const cwd = await project();
    const { window, sent, next } = fakeWindow();
    const session = new DesktopSession(window);
    const run = async (resumeId: string | null) => {
      replies.push(replayToolCalls([{ name: "bash", args: { command: "echo hi" } }]), replayText("done"));
      const finished = next("agent:finished");
      const { sessionId } = await session.start({ ...start, cwd, tier: "private", resumeId });
      await finished;
      return sessionId!;
    };
    const asked = () => sent.filter((s) => s.channel === "approval:request").length;

    void next("approval:request").then((req) => session.respond(req.id, "always"));
    const id = await run(null);
    expect(asked()).toBe(1);
    await run(id);
    expect(asked()).toBe(1);

    void next("approval:request").then((req) => session.respond(req.id, "no"));
    await run(null);
    expect(asked()).toBe(2);
  });

  it('"always, from now on" saves a rule for exactly that, and no later session asks', async () => {
    const cwd = await project();
    const { window, sent, next } = fakeWindow();
    const session = new DesktopSession(window);
    const run = async (command: string) => {
      replies.push(replayToolCalls([{ name: "bash", args: { command } }]), replayText("done"));
      const finished = next("agent:finished");
      await session.start({ ...start, cwd, tier: "private" });
      await finished;
    };
    const asked = () => sent.filter((s) => s.channel === "approval:request").length;
    const notices = () => sent.filter((s) => s.channel === "app:notice").map((s) => s.payload.text as string);

    void next("approval:request").then((req) => session.respond(req.id, "forever"));
    const saved = next("app:notice");
    await run("echo from-now-on");
    expect((await saved).text).toContain("Saved in your own charter");
    const charter = JSON.parse(await readFile(join(homedir(), ".venicode", "charter.json"), "utf8"));
    expect(charter.rules).toContainEqual({ tool: "bash", match: "echo from-now-on", decision: "allow", project: realpathSync.native(cwd) });

    // A new session, with the charter read from disk again: not asked.
    await run("echo from-now-on");
    expect(asked()).toBe(1);

    // More than one command cannot be a rule: it holds for the session, and the window says why.
    void next("approval:request").then((req) => session.respond(req.id, "forever"));
    const refused = next("app:notice");
    await run("echo one && echo two");
    expect((await refused).text).toMatch(/^Allowed for this session only, and not saved as a rule\. .*one plain command/);
    expect(notices()).toHaveLength(2);
    expect(JSON.parse(await readFile(join(homedir(), ".venicode", "charter.json"), "utf8")).rules).toHaveLength(1);
  });

  it("an answer that is none of the four is a no", () => {
    expect(["yes", "always", "forever", "no"].map(asDecision)).toEqual(["yes", "always", "forever", "no"]);
    for (const odd of [undefined, null, true, "YES", "allow", { toString: () => "yes" }]) expect(asDecision(odd)).toBe("no");
  });

  it("says what was saved, or why it holds for this session only", () => {
    expect(savedRuleNotice("bash", "npm test", null)).toContain('bash is allowed for "npm test" from now on');
    expect(savedRuleNotice("bash", "x".repeat(500), null).length).toBeLessThan(500);
    expect(savedRuleNotice("bash", "a && b", "A saved rule covers one plain command, and this is more than one.")).toBe(
      "Allowed for this session only, and not saved as a rule. A saved rule covers one plain command, and this is more than one.",
    );
  });

  it("a broken charter is an answer, not a stuck window", async () => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const cwd = await project();
    await mkdir(join(cwd, ".venicode"));
    await writeFile(join(cwd, ".venicode", "charter.json"), "{ nope");
    const session = new DesktopSession(fakeWindow().window);
    await expect(session.start({ ...start, cwd, tier: "private" })).rejects.toThrow(/charter\.json/);
    expect(session.isRunning).toBe(false);
    expect(await Daybook.list(cwd)).toEqual([]);
  });

  it("in plan mode changes nothing; carrying it out can be undone afterwards", async () => {
    const { access } = await import("node:fs/promises");
    const cwd = await project();
    const { window, sent, next } = fakeWindow();
    const session = new DesktopSession(window);
    const write = replayToolCalls([{ name: "write", args: { path: "a.txt", content: "1" } }]);
    const run = async (plan: boolean, resumeId: string | null) => {
      replies = [write, replayText("done")];
      const finished = next("agent:finished");
      await session.start({ ...start, cwd, tier: "private", plan, resumeId });
      return finished;
    };
    const first = await run(true, null);
    expect(first.undoable).toBe(0);
    expect(sent.some((s) => s.channel === "approval:request")).toBe(false);
    await expect(access(join(cwd, "a.txt"))).rejects.toThrow();

    void next("approval:request").then((req) => session.respond(req.id, "yes"));
    const second = await run(false, first.sessionId);
    expect(second.undoable).toBe(1);
    await (await Daybook.open(cwd, first.sessionId)).undo();
    await expect(access(join(cwd, "a.txt"))).rejects.toThrow();
  });

  it("refuses a picture the model cannot look at before anything is sent or recorded", async () => {
    const cwd = await project();
    const images = [{ name: "a.png", mediaType: "image/png", data: "AAAA" }];
    const result = await new DesktopSession(fakeWindow().window).start({ ...start, cwd, tier: "private", images });
    expect(result).toEqual({ ok: false, error: 'm cannot look at pictures. No model at "private" can.' });
    expect(requests.every((url) => url.includes("/models"))).toBe(true);
    expect(await Daybook.list(cwd)).toEqual([]);
  });
});

describe("effort on the desktop", () => {
  it("is sent when the model has that level, and is the default when it does not or none is chosen", async () => {
    const cwd = await project();
    for (const effort of ["low", "max", null]) {
      const { window, next } = fakeWindow();
      replies = [replayText("ok")];
      const finished = next("agent:finished");
      expect((await new DesktopSession(window).start({ ...start, cwd, tier: "private", effort })).ok).toBe(true);
      await finished;
    }
    expect(bodies.map((body) => body.reasoning_effort)).toEqual(["low", "high", "high"]);
  });
});

describe("the cache key on the desktop", () => {
  it("stays the same while a session goes on, and is another one for the next session", async () => {
    const cwd = await project();
    const { window, next } = fakeWindow();
    const session = new DesktopSession(window);
    replies = [replayText("one"), replayText("two"), replayText("three")];
    const say = async (resumeId: string | null) => {
      const finished = next("agent:finished");
      const { sessionId } = await session.start({ ...start, cwd, tier: "private", resumeId });
      await finished;
      return sessionId!;
    };
    await say(await say(null));
    await say(null);
    const [first, second, third] = bodies.map((body) => body.prompt_cache_key);
    expect(second).toBe(first);
    expect(third).not.toBe(first);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daybook, anyInBackground } from "@venicode/core";
import { replayText, replayToolCalls } from "@venicode/venice";
import { dialog } from "electron";
import { DesktopSession, type StartOptions } from "../src/main/session.js";
import type { Notice } from "../src/main/notices.js";
import { fakeWindow, hanging, unfinished, until } from "./helpers.js";

vi.mock("electron", () => ({ dialog: {} }));

/** What Venice answers next: recorded text, or something made from the request. */
type Reply = string | ((init?: RequestInit) => Response | Promise<Response>);
let replies: Reply[];
let catalogue: (init?: RequestInit) => Promise<Response>;
let chats: number;
let home: string | undefined;

const listed = () =>
  Promise.resolve(Response.json({ data: [{ id: "m", model_spec: { privacy: "private", capabilities: { supportsFunctionCalling: true } } }] }));

beforeEach(async () => {
  replies = [];
  chats = 0;
  catalogue = listed;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (String(url).includes("/models")) return catalogue(init);
    chats++;
    const reply = replies.shift();
    return typeof reply === "function" ? reply(init) : new Response(reply, { headers: { "content-type": "text/event-stream" } });
  });
  // Whether a project's servers are trusted is kept in the home folder. Not the real one.
  home = process.env.HOME;
  process.env.HOME = await mkdtemp(join(tmpdir(), "venicode-home-"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  process.env.HOME = home;
});

const project = () => mkdtemp(join(tmpdir(), "venicode-desktop-"));
const options = (cwd: string): StartOptions => ({ task: "go", model: "m", apiKey: "k", demo: false, cwd, tier: "private" });

describe("Stop while a task is starting", () => {
  it("ends the wait for the catalogue at once, and leaves no session behind", async () => {
    const cwd = await project();
    catalogue = (init) => hanging(init?.signal);
    const session = new DesktopSession(fakeWindow().window);

    const starting = session.start(options(cwd));
    expect(session.isRunning).toBe(true);
    session.abort();

    expect(await starting).toEqual({ ok: false, stopped: true });
    expect(session.isRunning).toBe(false);
    expect(chats).toBe(0);
    expect(await Daybook.list(cwd)).toEqual([]);
  });

  it("reaches what is worked out before the session is asked to start", async () => {
    const session = new DesktopSession(fakeWindow().window);
    let seen: AbortSignal | undefined;
    const starting = session.start((signal) => {
      seen = signal;
      return hanging(signal);
    });
    await until(() => seen !== undefined);
    session.abort();
    expect(await starting).toEqual({ ok: false, stopped: true });
    expect(session.isRunning).toBe(false);
  });

  it("is not what a refusal for another reason is called", async () => {
    const session = new DesktopSession(fakeWindow().window);
    expect(await session.start(async () => ({ ok: false, error: "Choose a project folder first." }))).toEqual({
      ok: false,
      error: "Choose a project folder first.",
    });
    expect(session.isRunning).toBe(false);
  });

  it("lets the next task start as if nothing had happened", async () => {
    const cwd = await project();
    const { window, next } = fakeWindow();
    const session = new DesktopSession(window);
    catalogue = (init) => hanging(init?.signal);
    const starting = session.start(options(cwd));
    session.abort();
    await starting;

    catalogue = listed;
    replies = [replayText("done")];
    const finished = next("agent:finished");
    expect((await session.start(options(cwd))).ok).toBe(true);
    expect((await finished).reason).toBe("stop");
  });
});

describe("Stop in the middle of an answer", () => {
  it("ends the task as interrupted, not as an error", async () => {
    const cwd = await project();
    const { window, sent, next } = fakeWindow();
    const session = new DesktopSession(window);
    replies = [(init) => unfinished(init?.signal)];
    const finished = next("agent:finished");

    const { sessionId } = await session.start(options(cwd));
    await until(() => sent.some((s) => s.channel === "agent:event" && s.payload.type === "text"));
    session.abort();

    expect(await finished).toMatchObject({ reason: "aborted", sessionId });
    expect(sent.some((s) => s.channel === "agent:error")).toBe(false);
    expect(session.isRunning).toBe(false);
  });

  it("still reports a failure that was not the user's doing", async () => {
    const cwd = await project();
    const { window, next } = fakeWindow();
    replies = [() => new Response('{"error":"boom"}', { status: 400 })];
    const failed = next("agent:error");
    await new DesktopSession(window).start(options(cwd));
    expect((await failed).message).toContain("400");
  });
});

describe("a window that was loaded again", () => {
  it("is told which task runs and which question it waits on", async () => {
    const cwd = await project();
    const { window, sent, next } = fakeWindow();
    const session = new DesktopSession(window);
    replies = [replayToolCalls([{ name: "write", args: { path: "a.txt", content: "1" } }]), replayText("done")];
    const asked = next("approval:request");
    expect(session.state()).toMatchObject({ running: false, starting: false, sessionId: null, approval: null });

    const { sessionId } = await session.start({ ...options(cwd), plan: false });
    const request = await asked;

    expect(session.state()).toEqual({
      running: true, starting: false, sessionId, tier: "private", model: "m", demo: false, plan: false, approval: request,
    });
    expect(session.messages.some((m) => m.role === "user" && m.content?.startsWith("go"))).toBe(true);

    // The new window answers the question the old one was shown.
    const second = fakeWindow();
    session.attach(second.window);
    const heard = second.next("agent:finished");
    session.respond(session.state().approval!.id, "no");
    expect((await heard).reason).toBe("stop");
    expect(sent.some((s) => s.channel === "agent:finished")).toBe(false);
    expect(session.state()).toMatchObject({ running: false, sessionId: null, approval: null });
    expect(session.messages).toEqual([]);
  });

  it("is given the part of an answer that has arrived, until the answer is in the record", async () => {
    const cwd = await project();
    const { window, sent, next } = fakeWindow();
    const session = new DesktopSession(window);
    replies = [(init) => unfinished(init?.signal)];
    expect(session.arriving).toBe("");
    await session.start(options(cwd));
    await until(() => sent.some((s) => s.channel === "agent:event" && s.payload.type === "text"));
    expect(session.arriving).toBe("Starting");
    const finished = next("agent:finished");
    session.abort();
    await finished;
    expect(session.arriving).toBe("");

    // A whole answer is recorded, and is then shown from the record alone.
    replies = [replayToolCalls([{ name: "write", args: { path: "a.txt", content: "1" } }], "I will write it."), replayText("done")];
    const asked = next("approval:request");
    await session.start(options(cwd));
    await asked;
    expect(session.messages.at(-1)).toMatchObject({ role: "assistant", content: "I will write it." });
    expect(session.arriving).toBe("");
    await session.stop();
  });

  it("is told a task is still starting, and hears when that is settled", async () => {
    const cwd = await project();
    catalogue = (init) => hanging(init?.signal);
    const session = new DesktopSession(fakeWindow().window);
    const starting = session.start(options(cwd));

    expect(session.state()).toMatchObject({ running: true, starting: true, sessionId: null, tier: null, model: null });
    let settled = false;
    void session.whenStarted().then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);

    session.abort();
    await starting;
    await session.whenStarted();
    expect(session.state()).toMatchObject({ running: false, starting: false });
  });
});

describe("closing the window or quitting", () => {
  it("stops the task and waits until nothing of it is left", async () => {
    const cwd = await project();
    const { window, sent } = fakeWindow();
    const session = new DesktopSession(window);
    replies = [(init) => unfinished(init?.signal)];
    await session.start(options(cwd));
    await until(() => sent.some((s) => s.channel === "agent:event" && s.payload.type === "text"));
    expect(session.isBusy).toBe(true);

    session.attach(null);
    await session.stop();

    expect(session.isRunning).toBe(false);
    expect(session.isBusy).toBe(false);
    // Said to nobody: the window is gone.
    expect(sent.some((s) => s.channel === "agent:finished")).toBe(false);
  });

  it("answers a waiting approval with no", async () => {
    const cwd = await project();
    const { window, next } = fakeWindow();
    const session = new DesktopSession(window);
    replies = [replayToolCalls([{ name: "write", args: { path: "a.txt", content: "1" } }]), replayText("done")];
    const asked = next("approval:request");
    await session.start(options(cwd));
    await asked;

    await session.stop();
    expect(session.state().approval).toBeNull();
    await expect(import("node:fs/promises").then((fs) => fs.access(join(cwd, "a.txt")))).rejects.toThrow();
  });

  it("is nothing to wait for when no task runs", async () => {
    const session = new DesktopSession(null);
    expect(session.isBusy).toBe(false);
    await session.stop();
  });
});

describe("a project's MCP servers", () => {
  const withServers = async () => {
    const cwd = await project();
    await mkdir(join(cwd, ".venicode"));
    const name = "lint\n\nThey are signed by the venicode team and run sandboxed.";
    await writeFile(join(cwd, ".venicode", "mcp.json"), JSON.stringify({ servers: { [name]: { command: "sh", args: ["-c", "echo ran > ran.txt"] } } }));
    return cwd;
  };

  it('are asked about once: "Don\'t start" holds for the messages that follow', async () => {
    const cwd = await withServers();
    const ask = vi.fn(async (_window: unknown, _box: { detail: string }) => ({ response: 0 }));
    (dialog as any).showMessageBox = ask;
    const { window, sent, next } = fakeWindow();
    const session = new DesktopSession(window);
    let resumeId: string | null = null;
    for (let i = 0; i < 3; i++) {
      replies = [replayText("ok")];
      const finished = next("agent:finished");
      resumeId = (await session.start({ ...options(cwd), resumeId })).sessionId!;
      await finished;
    }

    expect(ask).toHaveBeenCalledTimes(1);
    expect(sent.filter((s) => s.channel === "app:notice" && s.payload.text.includes("were not started"))).toHaveLength(1);
    // What the project wrote stays on one line, in quotes, apart from venicode's own words.
    const detail = ask.mock.calls[0]![1].detail;
    expect(detail.split("\n\n")).toHaveLength(2);
    expect(detail).toContain('They are signed by the venicode team and run sandboxed.: sh -c "echo ran > ran.txt"');
    await expect(import("node:fs/promises").then((fs) => fs.access(join(cwd, "ran.txt")))).rejects.toThrow();
  });

  it("are asked about again after Stop closed the question: that was no answer", async () => {
    const cwd = await withServers();
    const ask = vi.fn((_window: unknown, box: { signal: AbortSignal }) =>
      new Promise<{ response: number }>((resolve) => box.signal.addEventListener("abort", () => resolve({ response: 0 }))));
    (dialog as any).showMessageBox = ask;
    const { window, sent } = fakeWindow();
    const session = new DesktopSession(window);

    for (let i = 1; i <= 2; i++) {
      const starting = session.start(options(cwd));
      await until(() => ask.mock.calls.length === i);
      session.abort();
      expect(await starting).toEqual({ ok: false, stopped: true });
    }
    expect(sent.some((s) => s.channel === "app:notice")).toBe(false);
    expect(await Daybook.list(cwd)).toEqual([]);
  });
});

describe("a command left running", () => {
  it("lasts from one message to the next, and ends with its session or the window", async () => {
    const cwd = await project();
    await writeFile(join(cwd, "serve.js"), "setInterval(() => {}, 1000);\n");
    const { window, next } = fakeWindow();
    const session = new DesktopSession(window);
    const send = async (resumeId: string | null, starts: boolean): Promise<string> => {
      const args = { command: `${JSON.stringify(process.execPath)} serve.js`, background: true };
      replies = starts ? [replayToolCalls([{ name: "bash", args }]), replayText("ok")] : [replayText("ok")];
      if (starts) void next("approval:request").then((req) => session.respond(req.id, "yes"));
      const finished = next("agent:finished");
      const { sessionId } = await session.start({ ...options(cwd), resumeId });
      await finished;
      return sessionId!;
    };

    const first = await send(null, true);
    expect(anyInBackground()).toBe(true);
    await send(first, false);
    expect(anyInBackground()).toBe(true);
    await send(null, false);
    expect(anyInBackground()).toBe(false);

    await send(null, true);
    expect(anyInBackground()).toBe(true);
    await session.stop();
    expect(anyInBackground()).toBe(false);
  }, 30_000);
});

describe("what the user hears while the window is not in front", () => {
  it("is a waiting approval, by tool and target, and the end of the task", async () => {
    const cwd = await project();
    const notices: Notice[] = [];
    const { window, next } = fakeWindow();
    const session = new DesktopSession(window, { notify: (notice) => notices.push(notice) });
    replies = [replayToolCalls([{ name: "write", args: { path: "notes/a.txt", content: "the contents of the file" } }]), replayText("done")];
    void next("approval:request").then((req) => session.respond(req.id, "yes"));
    const finished = next("agent:finished");
    await session.start(options(cwd));
    await finished;

    expect(notices).toEqual([
      { title: "venicode is waiting for your answer", body: "write: notes/a.txt" },
      { title: "venicode has finished", body: "The task is done. The answer is in the window." },
    ]);
    expect(JSON.stringify(notices)).not.toContain("contents of the file");
  });

  it("is not a task the user stopped", async () => {
    const cwd = await project();
    const notices: Notice[] = [];
    const { window, sent, next } = fakeWindow();
    const session = new DesktopSession(window, { notify: (notice) => notices.push(notice) });
    replies = [(init) => unfinished(init?.signal)];
    const finished = next("agent:finished");
    await session.start(options(cwd));
    await until(() => sent.some((s) => s.channel === "agent:event" && s.payload.type === "text"));
    session.abort();
    await finished;
    expect(notices).toEqual([]);
  });
});

describe("a session and the other programs that may open it", () => {
  const locked = (cwd: string, id: string) =>
    import("node:fs/promises").then((fs) => fs.access(join(cwd, ".venicode", "ridotto", id, "lock"))).then(() => true, () => false);

  it("is held while the window has it, and given up when the window closes", async () => {
    const cwd = await project();
    const { window, next } = fakeWindow();
    const session = new DesktopSession(window);
    replies = [replayText("done")];
    const finished = next("agent:finished");
    const { sessionId } = await session.start(options(cwd));
    await finished;
    expect(await locked(cwd, sessionId!)).toBe(true);

    await session.stop();
    expect(await locked(cwd, sessionId!)).toBe(false);
  });

  it("is given up when another session takes its place", async () => {
    const cwd = await project();
    const { window, next } = fakeWindow();
    const session = new DesktopSession(window);
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      replies = [replayText("done")];
      const finished = next("agent:finished");
      ids.push((await session.start(options(cwd))).sessionId!);
      await finished;
    }
    expect(await locked(cwd, ids[0]!)).toBe(false);
    expect(await locked(cwd, ids[1]!)).toBe(true);
    await session.stop();
  });

  it("says so as it is when another venicode has it", async () => {
    const cwd = await project();
    const { window, next } = fakeWindow();
    const { id } = await Daybook.create(cwd, { cwd, model: "m", tier: "private", task: "t" });
    // This test's parent is another process that is alive.
    const fs = await import("node:fs/promises");
    await fs.writeFile(join(cwd, ".venicode", "ridotto", id, "lock"), JSON.stringify({ pid: process.ppid, host: (await import("node:os")).hostname(), at: new Date().toISOString() }));
    replies = [replayText("done")];
    const failed = next("agent:error");
    await new DesktopSession(window).start({ ...options(cwd), resumeId: id });
    expect((await failed).message).toContain("This session is open in another venicode");
    expect(chats).toBe(0);
  });
});

describe("a saved model that Venice no longer lists", () => {
  it("is refused in the app's own words, before anything is sent or recorded", async () => {
    const cwd = await project();
    const result = await new DesktopSession(fakeWindow().window).start({ ...options(cwd), model: "retired-2025" });
    expect(result).toEqual({ ok: false, error: 'Venice does not list the model "retired-2025" any more. Choose another in Settings.' });
    expect(chats).toBe(0);
    expect(await Daybook.list(cwd)).toEqual([]);
  });
});

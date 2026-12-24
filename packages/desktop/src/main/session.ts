import { dialog, type BrowserWindow } from "electron";
import { randomUUID } from "node:crypto";
import {
  Agent,
  Charter,
  DEFAULT_TOOLS,
  Daybook,
  McpHub,
  ToolRegistry,
  imageProblem,
  readMcpConfig,
  hasServers,
  isProjectTrusted,
  mcpFingerprint,
  trustProject,
  type AgentEvent,
  type ApprovalRequest,
  type DiffLine,
  type McpConfig,
} from "@venicode/core";
import { VeniceClient, pickCodingModel, weakensTier, type ImagePart, type Message, type PrivacyTier } from "@venicode/venice";
import { createDemoClient } from "./demo.js";
import { mcpQuestion } from "./mcpAsk.js";
import { approvalNotice, finishedNotice, type Notice } from "./notices.js";
import { eventForWindow } from "./toolrows.js";

/** `always` holds for the session; `forever` is also saved as a rule in the user's own charter. */
export type ApprovalDecision = "yes" | "no" | "always" | "forever";

/** What the window may answer an approval with. Anything else is a "no": silence is not consent. */
export function asDecision(answer: unknown): ApprovalDecision {
  return answer === "yes" || answer === "always" || answer === "forever" ? answer : "no";
}

/**
 * What is said after "Always, from now on". `why` is the charter's reason
 * for not saving the rule, or null when it is saved.
 */
export function savedRuleNotice(tool: string, target: string, why: string | null): string {
  const aim = target.length > 200 ? `${target.slice(0, 199)}…` : target;
  return why === null
    ? `Saved in your own charter (.venicode/charter.json in your home folder): ${tool} is allowed for "${aim}" from now on, in this project and every other. Remove the rule there to be asked again.`
    : `Allowed for this session only, and not saved as a rule. ${why}`;
}

export interface StartOptions {
  task: string;
  cwd: string;
  model: string;
  tier: PrivacyTier;
  apiKey: string | null;
  effort?: string | null;
  /** Stop asking the model once the session has cost this much. */
  maxCostUsd?: number | null;
  /** Fold the older part of the session once it is this large, in tokens; Infinity for the model's window alone. */
  compactAt?: number;
  demo: boolean;
  resumeId?: string | null;
  /** Look and think, but change nothing: the answer is a plan. */
  plan?: boolean;
  images?: ImagePart[];
}

/** `stopped` is the user's own Stop while the task was starting, which is not an error. */
export interface StartResult {
  ok: boolean;
  error?: string;
  stopped?: boolean;
  sessionId?: string;
}

/**
 * Works out what to start. It can be slow (the catalogue is on the network),
 * so it gets the run's signal: Stop has to end this part too.
 */
export type Prepare = (signal: AbortSignal) => Promise<StartOptions | StartResult>;

/** An approval as the window shows it. */
export interface ApprovalPayload {
  id: string;
  tool: string;
  target: string;
  title: string;
  diff: DiffLine[];
  body: string;
  stats: { added: number; removed: number };
}

/** What a window needs to pick a task up again after it was reloaded or reopened. */
export interface SessionState {
  running: boolean;
  /** Running, but not yet far enough to say with which model or in which session. */
  starting: boolean;
  sessionId: string | null;
  tier: PrivacyTier | null;
  model: string | null;
  demo: boolean;
  plan: boolean;
  /** The question the task is waiting on, if it is waiting on one. */
  approval: ApprovalPayload | null;
}

export interface SessionHooks {
  /** Something the user should hear about even when the window is not in front. */
  notify?: (notice: Notice) => void;
}

const STOPPED: StartResult = { ok: false, stopped: true };
const NO_SERVERS: McpConfig = { servers: {} };

/**
 * fetch, ended by `signal` wherever the caller brought no signal of its own.
 * The request for the catalogue has none, and Stop has to end that one too.
 */
export function stoppableFetch(signal: AbortSignal): typeof fetch {
  return (input, init) => fetch(input, { ...init, signal: init?.signal ?? signal });
}

/** How long the MCP client takes at most to end a server that did not answer: two waits of two seconds. */
const SERVER_END_MS = 4200;

/** A wait that does not keep a process alive on its own. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

/** The promise's value, or null the moment the run is stopped: Stop does not wait for a slow start. */
function unlessStopped<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve, reject) => {
    const stop = (): void => resolve(null);
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/**
 * The app's one agent, bridged to whichever window is open.
 *
 * Approvals cross the process boundary: the main process pauses the tool call
 * on a promise, the renderer shows the diff, and the answer resolves it. The
 * agent never proceeds on a timeout or a default — silence is not consent.
 *
 * There is one of these for the life of the app. A window that is closed and
 * opened again, or reloaded, attaches to the same one and asks it where
 * things stand, so no task is left running where nothing can reach it.
 */
export class DesktopSession {
  private readonly pending = new Map<string, { payload: ApprovalPayload; answer: (decision: ApprovalDecision) => void }>();
  private controller: AbortController | null = null;
  private charter: Charter | null = null;
  private daybook: Daybook | null = null;
  private running = false;
  /** The task that is running, once it is known what it runs with. */
  private current: { sessionId: string; tier: PrivacyTier; model: string; demo: boolean; plan: boolean } | null = null;
  /** Settles when the task that is starting has started or has not; then when it is over. */
  private started: Promise<void> = Promise.resolve();
  private ended: Promise<void> = Promise.resolve();
  /** What goes on a moment longer than a run, such as a server closing. Quitting waits for it. */
  private readonly closing = new Set<Promise<void>>();
  /** What the model has said in the answer that is still arriving. */
  private streamed = "";
  /**
   * What "always this session" was said to. Every message starts a new run
   * with a freshly loaded charter, so the answers are kept here and handed on.
   */
  private allowed: { session: string; tool: string; target: string }[] = [];
  /** Projects whose MCP servers the user said not to start. Asked once, not with every message. */
  private readonly declined = new Set<string>();

  /** Each message is a new run; Venice should still see one conversation. */
  private cache = { session: "", key: "" };

  constructor(private window: BrowserWindow | null = null, private readonly hooks: SessionHooks = {}) {}

  /** The window that hears from now on. */
  attach(window: BrowserWindow | null): void {
    this.window = window;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Something of a task is still going on: the task itself, or what it leaves to close. */
  get isBusy(): boolean {
    return this.running || this.closing.size > 0;
  }

  get sessionId(): string | null {
    return this.daybook?.id ?? null;
  }

  /** The record of the task that is running, to show a window that missed it. */
  get messages(): readonly Message[] {
    return this.current ? this.daybook?.messages ?? [] : [];
  }

  /** The part of an answer that has arrived but is not in the record yet. */
  get arriving(): string {
    const last = this.messages.at(-1);
    // Once the answer is whole it is recorded, and that is the copy to show.
    return last?.role === "assistant" && last.content === this.streamed ? "" : this.streamed;
  }

  state(): SessionState {
    const [waiting] = this.pending.values();
    return {
      running: this.running,
      starting: this.running && this.current === null,
      sessionId: this.current?.sessionId ?? null,
      tier: this.current?.tier ?? null,
      model: this.current?.model ?? null,
      demo: this.current?.demo ?? false,
      plan: this.current?.plan ?? false,
      approval: waiting?.payload ?? null,
    };
  }

  /** Resolves once a task that is starting has taken its first step and recorded what it was asked, or has failed to start. */
  whenStarted(): Promise<void> {
    return this.started;
  }

  private send(channel: string, payload: unknown): void {
    if (this.window && !this.window.isDestroyed()) this.window.webContents.send(channel, payload);
  }

  async start(options: StartOptions | Prepare): Promise<StartResult> {
    if (this.running) return { ok: false, error: "A task is already running." };
    // Taken before the first await, so a second click cannot start a second run.
    this.running = true;
    // Made before anything slow happens, so Stop works from the first moment.
    const controller = new AbortController();
    this.controller = controller;
    let end: () => void = () => {};
    this.ended = new Promise<void>((resolve) => (end = resolve));
    let settle: () => void = () => {};
    this.started = new Promise<void>((resolve) => (settle = resolve));

    let started = false;
    try {
      const ready = typeof options === "function" ? await options(controller.signal) : options;
      if ("ok" in ready) return controller.signal.aborted ? STOPPED : ready;
      const result = await this.begin(ready, controller, end, settle);
      started = result.ok;
      return result;
    } catch (err) {
      // Whatever was cut off by Stop threw something; the user knows why.
      if (controller.signal.aborted) return STOPPED;
      throw err;
    } finally {
      // A run that began says for itself when there is something to show.
      if (!started) {
        this.running = false;
        this.controller = null;
        end();
        settle();
      }
    }
  }

  private async begin(options: StartOptions, controller: AbortController, end: () => void, shown: () => void): Promise<StartResult> {
    const { signal } = controller;
    // The session of the last task is given up before the next one is opened:
    // it is being replaced, or opened again from its record.
    await this.daybook?.close().catch(() => {});
    // Continuing resends the whole transcript, so it may not go out at a
    // weaker tier than it was recorded at.
    const reopened = options.resumeId ? await Daybook.open(options.cwd, options.resumeId) : null;
    if (reopened && weakensTier(reopened.info.tier, options.tier)) {
      return {
        ok: false,
        error:
          `This session was recorded at "${reopened.info.tier}". Continuing it at "${options.tier}" would resend all of it at a weaker tier. ` +
          `Set the tier back to "${reopened.info.tier}" in Settings, or start a new session.`,
      };
    }

    const client = options.demo
      ? createDemoClient()
      : new VeniceClient({ apiKey: options.apiKey ?? "", tier: options.tier, fetchImpl: stoppableFetch(signal) });

    // Fail closed before a single character of the prompt leaves the machine.
    let contextLimit: number | undefined;
    let maxImages: number | undefined;
    let effort: string | undefined;
    if (!options.demo) {
      if (!options.apiKey) return { ok: false, error: "No Venice API key." };
      try {
        const models = await client.models();
        const model = models.get(options.model);
        // Said here in plain words: this is the app's own check, not an answer from Venice.
        if (!model) return { ok: false, error: `Venice does not list the model "${options.model}" any more. Choose another in Settings.` };
        await client.verifyTier(options.model);
        const count = options.images?.length ?? 0;
        const problem = imageProblem(model, count);
        if (problem) {
          const other = pickCodingModel(models, options.tier, { images: count });
          return { ok: false, error: `${problem} ${other ? `Choose ${other.id} in Settings.` : `No model at "${options.tier}" can.`}` };
        }
        contextLimit = model.contextLength ?? undefined;
        maxImages = model.maxImages;
        // The setting outlives a change of model; one without that level runs at its default.
        if (options.effort && model.efforts?.includes(options.effort)) effort = options.effort;
      } catch (err) {
        if (signal.aborted) return STOPPED;
        return { ok: false, error: (err as Error).message };
      }
    }

    const charter = await Charter.load(options.cwd);
    if (charter.ignoredRules.length > 0) {
      this.send("app:notice", {
        text: `.venicode/charter.json: ${charter.ignoredRules.length} allow rule(s) ignored — a project can only tighten the charter. Put rules you trust in ~/.venicode/charter.json.`,
      });
    }

    // MCP servers declared by the project. A server that will not start is
    // reported to the window and skipped, never fatal. They come before the
    // record is made: they are the slow part of starting, and a task stopped
    // while they start should leave no empty session behind.
    const connecting = McpHub.connect(await this.trustedMcpConfig(options.cwd, signal), { cwd: options.cwd });
    this.waitOutFailures(connecting);
    const mcp = await unlessStopped(connecting, signal);
    if (!mcp || signal.aborted) {
      this.closeLater(connecting);
      return STOPPED;
    }
    for (const failure of mcp.errors) {
      this.send("mcp:error", failure);
    }

    const daybook = reopened ?? await Daybook.create(options.cwd, {
      cwd: options.cwd,
      model: options.model,
      tier: options.tier,
      task: options.task,
    });
    await daybook.raiseTier(options.tier);
    this.charter = charter;
    this.daybook = daybook;
    if (this.cache.session !== daybook.id) this.cache = { session: daybook.id, key: randomUUID() };
    this.allowed = this.allowed.filter((a) => a.session === daybook.id);
    for (const { tool, target } of this.allowed) charter.allowForSession(tool, target);

    const sessionId = daybook.id;
    this.current = { sessionId, tier: options.tier, model: options.model, demo: options.demo, plan: options.plan === true };
    let turns = 0;

    const agent = new Agent({
      client,
      model: options.model,
      cwd: options.cwd,
      charter,
      registry: new ToolRegistry([...DEFAULT_TOOLS, ...mcp.tools()]),
      daybook,
      cacheKey: this.cache.key,
      contextLimit,
      ...(maxImages !== undefined ? { maxImages } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(!options.demo && typeof options.maxCostUsd === "number" ? { maxCostUsd: options.maxCostUsd } : {}),
      ...(options.compactAt !== undefined ? { compactAt: options.compactAt } : {}),
      // The demo's model is a recording and has no answer to an extra question.
      checkWork: !options.demo,
      signal,
      approve: (req) => this.askWindow(req),
      onEvent: (event: AgentEvent) => {
        // By its first event the run has recorded what it was asked.
        shown();
        if (event.type === "turn") turns = event.n;
        // An answer starts with a turn, and starts over when a request is tried again.
        if (event.type === "turn" || event.type === "retry") this.streamed = "";
        if (event.type === "text") this.streamed += event.text;
        // Not the event itself: a tool's arguments and output are cut and cleaned for the window.
        this.send("agent:event", eventForWindow(event));
      },
    });

    // The window may send the next message the moment it hears this one is
    // over, so that is said last, once everything here is closed.
    void (async () => {
      let ending: [channel: string, payload: unknown];
      let reason: string;
      try {
        const result = await agent.run(options.task, { plan: options.plan === true, images: options.images ?? [] });
        await daybook.flush();
        const { finalText, usage } = result;
        reason = result.reason;
        ending = ["agent:finished", { reason, turns: result.turns, finalText, usage, sessionId, undoable: await daybook.changes.count() }];
      } catch (err) {
        const undoable = await daybook.changes.count().catch(() => 0);
        // The user's own Stop is not a failure, whatever the request threw when it was cut off.
        reason = signal.aborted ? "aborted" : "error";
        ending = signal.aborted
          ? ["agent:finished", { reason, turns, finalText: "", usage: null, sessionId, undoable }]
          : ["agent:error", { message: (err as Error).message, undoable }];
      }
      this.closeLater(mcp);
      this.rejectPending();
      this.running = false;
      this.controller = null;
      this.current = null;
      this.streamed = "";
      this.send(...ending);
      const notice = finishedNotice(reason);
      if (notice) this.hooks.notify?.(notice);
      shown();
      end();
    })();

    return { ok: true, sessionId };
  }

  /**
   * A server that did not answer is ended by the MCP client on its own, and
   * nothing can wait for that: it closes the server's input, then ends the
   * process, within about four seconds. Until then the app counts as busy, so
   * quitting in that moment does not leave the process behind.
   */
  private waitOutFailures(connecting: Promise<McpHub>): void {
    const over: Promise<void> = connecting
      .then((hub) => (hub.errors.length > 0 ? pause(SERVER_END_MS) : undefined))
      .catch(() => {})
      .finally(() => this.closing.delete(over));
    this.closing.add(over);
  }

  /** Close a project's servers, now or when they have finished starting, and remember that it is under way. */
  private closeLater(hub: McpHub | Promise<McpHub>): void {
    const closed: Promise<void> = Promise.resolve(hub)
      .then((connected) => connected.close())
      .catch(() => {})
      .finally(() => this.closing.delete(closed));
    this.closing.add(closed);
  }

  /**
   * The project's MCP servers, only once the user has agreed to run them.
   * They are commands that came with the folder; the answer is remembered for
   * exactly this configuration and asked again if it changes.
   */
  private async trustedMcpConfig(cwd: string, signal: AbortSignal): Promise<McpConfig> {
    const { config, problems } = await readMcpConfig(cwd);
    for (const problem of problems) this.send("app:notice", { text: `.venicode/mcp.json: ${problem}.` });
    if (!hasServers(config) || (await isProjectTrusted(cwd, config))) return config;
    if (!this.window || this.window.isDestroyed() || signal.aborted) return NO_SERVERS;

    // A "no" holds until the app is closed or the list changes. Asking again
    // with every message teaches people to press the other button.
    const asked = `${cwd}\n${mcpFingerprint(config)}`;
    if (this.declined.has(asked)) return NO_SERVERS;

    const { response } = await dialog.showMessageBox(this.window, {
      type: "warning",
      buttons: ["Don't start", "Start them"],
      defaultId: 0,
      cancelId: 0,
      message: "This project wants to start MCP servers",
      detail: mcpQuestion(config),
      // Stop closes the question; that is not an answer to it.
      signal,
    });
    if (signal.aborted) return NO_SERVERS;
    if (response === 1) {
      await trustProject(cwd, config);
      return config;
    }
    this.declined.add(asked);
    this.send("app:notice", {
      text: "The project's MCP servers were not started. You are asked again when .venicode/mcp.json changes, or the next time you open the app.",
    });
    return NO_SERVERS;
  }

  /** Ask the window, and wait. There is no default answer. */
  private askWindow(req: ApprovalRequest): Promise<boolean> {
    const id = randomUUID();
    const payload: ApprovalPayload = {
      id,
      tool: req.tool,
      target: req.target,
      title: req.preview.title,
      diff: req.preview.diff,
      body: req.preview.body,
      stats: req.preview.stats,
    };
    return new Promise<boolean>((resolve) => {
      this.pending.set(id, {
        payload,
        answer: (decision) => {
          if (decision === "always" || decision === "forever") {
            this.charter?.allowForSession(req.tool, req.target);
            // Kept for the session either way: a rule that could not be saved still holds here.
            if (this.daybook) this.allowed.push({ session: this.daybook.id, tool: req.tool, target: req.target });
          }
          if (decision === "forever") void this.saveRule(req.tool, req.target);
          resolve(decision !== "no");
        },
      });
      this.send("approval:request", payload);
      this.hooks.notify?.(approvalNotice(req.tool, req.target));
    });
  }

  /** Write the rule to the user's own charter, and say what came of it: saved, or why not. */
  private async saveRule(tool: string, target: string): Promise<void> {
    let why: string | null;
    try {
      why = this.charter ? await this.charter.allowAlways(tool, target) : "There is no task to save it for.";
    } catch (err) {
      why = (err as Error).message;
    }
    this.send("app:notice", { text: savedRuleNotice(tool, target, why) });
  }

  respond(id: string, decision: ApprovalDecision): void {
    const waiting = this.pending.get(id);
    if (!waiting) return;
    this.pending.delete(id);
    waiting.answer(decision);
  }

  abort(): void {
    this.controller?.abort();
    this.rejectPending();
  }

  /**
   * Stop, and wait until nothing of the task is left: no request, no command,
   * no server. For when the window closes or the app quits, where a task that
   * went on would have nobody to answer it or to stop it.
   */
  async stop(): Promise<void> {
    this.abort();
    await this.ended;
    await Promise.all([...this.closing]);
    // The session is nobody's now: another venicode may carry it on.
    await this.daybook?.close().catch(() => {});
  }

  /** An aborted run must not leave the UI waiting on a dialog that can never land. */
  private rejectPending(): void {
    for (const [id, waiting] of this.pending) {
      this.pending.delete(id);
      waiting.answer("no");
    }
  }
}

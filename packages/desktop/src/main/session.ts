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
  describeServers,
  hasServers,
  isProjectTrusted,
  trustProject,
  type AgentEvent,
  type ApprovalRequest,
  type McpConfig,
} from "@venicode/core";
import { VeniceClient, pickCodingModel, weakensTier, type ImagePart, type PrivacyTier } from "@venicode/venice";
import { createDemoClient } from "./demo.js";

export type ApprovalDecision = "yes" | "no" | "always";

export interface StartOptions {
  task: string;
  cwd: string;
  model: string;
  tier: PrivacyTier;
  apiKey: string | null;
  effort?: string | null;
  /** Stop asking the model once the session has cost this much. */
  maxCostUsd?: number | null;
  demo: boolean;
  resumeId?: string | null;
  /** Look and think, but change nothing: the answer is a plan. */
  plan?: boolean;
  images?: ImagePart[];
}

/**
 * One running agent, bridged to a window.
 *
 * Approvals cross the process boundary: the main process pauses the tool call
 * on a promise, the renderer shows the diff, and the answer resolves it. The
 * agent never proceeds on a timeout or a default — silence is not consent.
 */
export class DesktopSession {
  private readonly pending = new Map<string, (decision: ApprovalDecision) => void>();
  private controller: AbortController | null = null;
  private charter: Charter | null = null;
  private daybook: Daybook | null = null;
  private mcp: McpHub | null = null;
  private running = false;
  /**
   * What "always this session" was said to. Every message starts a new run
   * with a freshly loaded charter, so the answers are kept here and handed on.
   */
  private allowed: { session: string; tool: string; target: string }[] = [];

  /** Each message is a new run; Venice should still see one conversation. */
  private cache = { session: "", key: "" };

  constructor(private readonly window: BrowserWindow) {}

  get isRunning(): boolean {
    return this.running;
  }

  get sessionId(): string | null {
    return this.daybook?.id ?? null;
  }

  private send(channel: string, payload: unknown): void {
    if (!this.window.isDestroyed()) this.window.webContents.send(channel, payload);
  }

  async start(options: StartOptions): Promise<{ ok: boolean; error?: string; sessionId?: string }> {
    if (this.running) return { ok: false, error: "A task is already running." };
    // Taken before the first await, so a second click cannot start a second run.
    this.running = true;
    let started = false;
    try {
      const result = await this.begin(options);
      started = result.ok;
      return result;
    } finally {
      if (!started) this.running = false;
    }
  }

  private async begin(options: StartOptions): Promise<{ ok: boolean; error?: string; sessionId?: string }> {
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
      : new VeniceClient({ apiKey: options.apiKey ?? "", tier: options.tier });

    // Fail closed before a single character of the prompt leaves the machine.
    let contextLimit: number | undefined;
    let maxImages: number | undefined;
    let effort: string | undefined;
    if (!options.demo) {
      if (!options.apiKey) return { ok: false, error: "No Venice API key." };
      try {
        await client.verifyTier(options.model);
        const models = await client.models();
        const model = models.get(options.model);
        const count = options.images?.length ?? 0;
        const problem = imageProblem(model, count);
        if (problem) {
          const other = pickCodingModel(models, options.tier, { images: count });
          return { ok: false, error: `${problem} ${other ? `Choose ${other.id} in Settings.` : `No model at "${options.tier}" can.`}` };
        }
        contextLimit = model?.contextLength ?? undefined;
        maxImages = model?.maxImages;
        // The setting outlives a change of model; one without that level runs at its default.
        if (options.effort && model?.efforts?.includes(options.effort)) effort = options.effort;
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    }

    this.charter = await Charter.load(options.cwd);
    if (this.charter.ignoredRules.length > 0) {
      this.send("app:notice", {
        text: `.venicode/charter.json: ${this.charter.ignoredRules.length} allow rule(s) ignored — a project can only tighten the charter. Put rules you trust in ~/.venicode/charter.json.`,
      });
    }
    const daybook = reopened ?? await Daybook.create(options.cwd, {
      cwd: options.cwd,
      model: options.model,
      tier: options.tier,
      task: options.task,
    });
    await daybook.raiseTier(options.tier);
    this.daybook = daybook;
    if (this.cache.session !== daybook.id) this.cache = { session: daybook.id, key: randomUUID() };
    this.allowed = this.allowed.filter((a) => a.session === daybook.id);
    for (const { tool, target } of this.allowed) this.charter.allowForSession(tool, target);

    // MCP servers declared by the project. A server that will not start is
    // reported to the window and skipped, never fatal.
    this.mcp = await McpHub.connect(await this.trustedMcpConfig(options.cwd), { cwd: options.cwd });
    for (const failure of this.mcp.errors) {
      this.send("mcp:error", failure);
    }

    this.controller = new AbortController();

    const agent = new Agent({
      client,
      model: options.model,
      cwd: options.cwd,
      charter: this.charter,
      registry: new ToolRegistry([...DEFAULT_TOOLS, ...this.mcp.tools()]),
      daybook: this.daybook,
      cacheKey: this.cache.key,
      contextLimit,
      ...(maxImages !== undefined ? { maxImages } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(!options.demo && typeof options.maxCostUsd === "number" ? { maxCostUsd: options.maxCostUsd } : {}),
      // The demo's model is a recording and has no answer to an extra question.
      checkWork: !options.demo,
      signal: this.controller.signal,
      approve: (req) => this.askWindow(req),
      onEvent: (event: AgentEvent) => this.send("agent:event", event),
    });

    const sessionId = daybook.id;
    // The window may send the next message the moment it hears this one is
    // over, so that is said last, once everything here is closed.
    void (async () => {
      let ending: [channel: string, payload: unknown];
      try {
        const result = await agent.run(options.task, { plan: options.plan === true, images: options.images ?? [] });
        await daybook.flush();
        const { reason, turns, finalText, usage } = result;
        ending = ["agent:finished", { reason, turns, finalText, usage, sessionId, undoable: await daybook.changes.count() }];
      } catch (err) {
        ending = ["agent:error", { message: (err as Error).message, undoable: await daybook.changes.count() }];
      }
      void this.mcp?.close();
      this.mcp = null;
      this.rejectPending();
      this.running = false;
      this.send(...ending);
    })();

    return { ok: true, sessionId };
  }

  /**
   * The project's MCP servers, only once the user has agreed to run them.
   * They are commands that came with the folder; the answer is remembered for
   * exactly this configuration and asked again if it changes.
   */
  private async trustedMcpConfig(cwd: string): Promise<McpConfig> {
    const { config, problems } = await readMcpConfig(cwd);
    for (const problem of problems) this.send("app:notice", { text: `.venicode/mcp.json: ${problem}.` });
    if (!hasServers(config) || (await isProjectTrusted(cwd, config))) return config;
    if (this.window.isDestroyed()) return { servers: {} };

    const { response } = await dialog.showMessageBox(this.window, {
      type: "warning",
      buttons: ["Don't start", "Start them"],
      defaultId: 0,
      cancelId: 0,
      message: "This project wants to start MCP servers",
      detail: `${describeServers(config).join("\n")}\n\nThey run with your user's permissions. Start them only if you trust this project.`,
    });
    if (response === 1) {
      await trustProject(cwd, config);
      return config;
    }
    return { servers: {} };
  }

  /** Ask the window, and wait. There is no default answer. */
  private askWindow(req: ApprovalRequest): Promise<boolean> {
    const id = randomUUID();
    return new Promise<boolean>((resolve) => {
      this.pending.set(id, (decision) => {
        if (decision === "always") {
          this.charter?.allowForSession(req.tool, req.target);
          if (this.daybook) this.allowed.push({ session: this.daybook.id, tool: req.tool, target: req.target });
        }
        resolve(decision !== "no");
      });
      this.send("approval:request", {
        id,
        tool: req.tool,
        target: req.target,
        title: req.preview.title,
        diff: req.preview.diff,
        body: req.preview.body,
        stats: req.preview.stats,
      });
    });
  }

  respond(id: string, decision: ApprovalDecision): void {
    const resolve = this.pending.get(id);
    if (!resolve) return;
    this.pending.delete(id);
    resolve(decision);
  }

  abort(): void {
    this.controller?.abort();
    this.rejectPending();
  }

  /** An aborted run must not leave the UI waiting on a dialog that can never land. */
  private rejectPending(): void {
    for (const [id, resolve] of this.pending) {
      this.pending.delete(id);
      resolve("no");
    }
  }
}

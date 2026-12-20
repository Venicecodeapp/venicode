import { dialog, type BrowserWindow } from "electron";
import { randomUUID } from "node:crypto";
import {
  Agent,
  Charter,
  DEFAULT_TOOLS,
  Daybook,
  McpHub,
  ToolRegistry,
  loadMcpConfig,
  describeServers,
  hasServers,
  isProjectTrusted,
  trustProject,
  type AgentEvent,
  type ApprovalRequest,
  type McpConfig,
} from "@veniceapp/core";
import { VeniceClient, type PrivacyTier } from "@veniceapp/venice";
import { createDemoClient } from "./demo.js";

export type ApprovalDecision = "yes" | "no" | "always";

export interface StartOptions {
  task: string;
  cwd: string;
  model: string;
  tier: PrivacyTier;
  apiKey: string | null;
  demo: boolean;
  resumeId?: string | null;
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

    const client = options.demo
      ? createDemoClient()
      : new VeniceClient({ apiKey: options.apiKey ?? "", tier: options.tier });

    // Fail closed before a single character of the prompt leaves the machine.
    let contextLimit: number | undefined;
    if (!options.demo) {
      if (!options.apiKey) return { ok: false, error: "No Venice API key." };
      try {
        await client.verifyTier(options.model);
        const models = await client.models();
        contextLimit = models.get(options.model)?.contextLength ?? undefined;
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    }

    this.charter = await Charter.load(options.cwd);
    if (this.charter.ignoredRules.length > 0) {
      this.send("app:notice", {
        text: `.veniceapp/charter.json: ${this.charter.ignoredRules.length} allow rule(s) ignored — a project can only tighten the charter. Put rules you trust in ~/.veniceapp/charter.json.`,
      });
    }
    this.daybook = options.resumeId
      ? await Daybook.open(options.cwd, options.resumeId)
      : await Daybook.create(options.cwd, {
          cwd: options.cwd,
          model: options.model,
          tier: options.tier,
          task: options.task,
        });

    // MCP servers declared by the project. A server that will not start is
    // reported to the window and skipped, never fatal.
    this.mcp = await McpHub.connect(await this.trustedMcpConfig(options.cwd), { cwd: options.cwd });
    for (const failure of this.mcp.errors) {
      this.send("mcp:error", failure);
    }

    this.controller = new AbortController();
    this.running = true;

    const agent = new Agent({
      client,
      model: options.model,
      cwd: options.cwd,
      charter: this.charter,
      registry: new ToolRegistry([...DEFAULT_TOOLS, ...this.mcp.tools()]),
      daybook: this.daybook,
      contextLimit,
      signal: this.controller.signal,
      approve: (req) => this.askWindow(req),
      onEvent: (event: AgentEvent) => this.send("agent:event", event),
    });

    const sessionId = this.daybook.id;
    void agent
      .run(options.task)
      .then(async (result) => {
        await this.daybook?.flush();
        this.send("agent:finished", {
          reason: result.reason,
          turns: result.turns,
          finalText: result.finalText,
          usage: result.usage,
          sessionId,
        });
      })
      .catch((err: unknown) => {
        this.send("agent:error", { message: (err as Error).message });
      })
      .finally(() => {
        this.running = false;
        this.rejectPending();
        void this.mcp?.close();
        this.mcp = null;
      });

    return { ok: true, sessionId };
  }

  /**
   * The project's MCP servers, only once the user has agreed to run them.
   * They are commands that came with the folder; the answer is remembered for
   * exactly this configuration and asked again if it changes.
   */
  private async trustedMcpConfig(cwd: string): Promise<McpConfig> {
    const config = await loadMcpConfig(cwd);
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

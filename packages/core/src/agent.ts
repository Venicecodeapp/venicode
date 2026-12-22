import type { Message, ToolCall, VeniceClient, Usage } from "@venicode/venice";
import { ToolRegistry } from "./tools/registry.js";
import { ToolError, type Tool, type ToolContext } from "./tools/types.js";
import { displayPath, isInside, realPath, resolvePath } from "./tools/paths.js";
import { Charter, PATH_TOOLS, type Decision, type DecideContext } from "./charter.js";
import { buildSystemPrompt, readGitContext, readPromissione } from "./prompt.js";
import { buildPreview, type Preview } from "./unmask.js";
import { compact, shouldCompact, estimateTokens, type LedgerOptions } from "./ledger.js";
import type { Daybook } from "./daybook.js";
import { INTERRUPTED, repairExchanges, unansweredCalls, unlessAborted } from "./exchanges.js";

export type AgentEvent =
  | { type: "turn"; n: number }
  | { type: "text"; text: string }
  | { type: "tool-start"; name: string; target: string; input: unknown }
  | { type: "tool-end"; name: string; target: string; ok: boolean; result: string }
  | { type: "permission"; name: string; target: string; decision: Decision }
  | { type: "ledger"; before: number; after: number; summarised: number; elided: number }
  | { type: "done"; reason: "stop" | "max-turns" | "aborted" };

export interface ApprovalRequest {
  tool: string;
  target: string;
  input: unknown;
  /** The diff or command the user is actually approving. */
  preview: Preview;
}

export interface AgentOptions {
  client: VeniceClient;
  model: string;
  cwd: string;
  registry?: ToolRegistry;
  charter?: Charter;
  maxTurns?: number;
  /** Append-only session record. Pass a reopened one to resume. */
  daybook?: Daybook;
  /**
   * The model's context window. Given one, the agent compacts the
   * conversation before it overflows. Without one, no compaction happens.
   */
  contextLimit?: number;
  ledger?: Omit<LedgerOptions, "contextLimit">;
  /** Called when the charter says "ask". Returning false refuses the call. */
  approve?: (req: ApprovalRequest) => Promise<boolean>;
  onEvent?: (event: AgentEvent) => void;
  signal?: AbortSignal;
}

export interface AgentResult {
  messages: Message[];
  turns: number;
  reason: "stop" | "max-turns" | "aborted";
  finalText: string;
  usage: Usage | null;
}

export class Agent {
  private readonly registry: ToolRegistry;
  private readonly charter: Charter;
  private readonly maxTurns: number;
  private readonly ctx: ToolContext;
  /** Shared with the daybook when one is attached, so both stay in step. */
  readonly messages: Message[];
  /**
   * What actually goes to the model.
   *
   * The daybook keeps everything; this is the compacted view. Separating them
   * is the whole point of the ledger: the record on disk stays complete even
   * after the conversation sent upstream has been summarised.
   */
  private wire: Message[];
  /** Wire size just after the last compaction, to stop it repeating pointlessly. */
  private compactedAt: number | null = null;
  /** The project folder with symlinks resolved; "inside the project" is judged against this. */
  private readonly realCwd: string;

  constructor(private readonly opts: AgentOptions) {
    this.registry = opts.registry ?? new ToolRegistry();
    this.charter = opts.charter ?? new Charter();
    this.maxTurns = opts.maxTurns ?? 50;
    this.messages = opts.daybook ? opts.daybook.messages : [];
    // A record from a process that was killed mid-tool may hold requests with
    // no replies; the provider would refuse every request after them.
    this.wire = repairExchanges(this.messages);
    this.realCwd = realPath(opts.cwd);
    this.ctx = {
      cwd: opts.cwd,
      readFiles: new Set<string>(),
      signal: opts.signal,
      isSecret: (abs) => {
        const real = realPath(abs);
        return (
          this.charter.isDeniedAlways("read", displayPath(this.opts.cwd, abs)) ||
          this.charter.isDeniedAlways("read", displayPath(this.realCwd, real))
        );
      },
    };

    // Resuming replays the conversation but deliberately NOT the set of files
    // already read: a new process has not seen them, so edit must re-read
    // before it is allowed to touch anything.
  }

  /** Every message the model sees is written to the daybook as it happens. */
  private async record(message: Message): Promise<void> {
    if (this.opts.daybook) {
      await this.opts.daybook.append(message);
    } else {
      this.messages.push(message);
    }
    this.wire.push(message);
  }

  private emit(event: AgentEvent): void {
    this.opts.onEvent?.(event);
  }

  /**
   * Run one task to completion.
   *
   * `signal` is per run, not per agent: an interactive session keeps one agent
   * for the whole conversation but must be able to interrupt a single task and
   * then carry on. An AbortController cannot be un-aborted, so the signal has
   * to arrive here rather than in the constructor.
   */
  async run(task: string, runOpts: { signal?: AbortSignal } = {}): Promise<AgentResult> {
    const signal = runOpts.signal ?? this.opts.signal;
    this.ctx.signal = signal;

    // Close any exchange the last run left open, on disk as well as on the
    // wire, before the new task is added after it.
    for (const id of unansweredCalls(this.messages)) {
      const call = this.messages.flatMap((m) => m.tool_calls ?? []).find((c) => c.id === id);
      await this.record({ role: "tool", tool_call_id: id, name: call?.function.name ?? "tool", content: INTERRUPTED });
    }
    // The wire was mended when it was loaded; drop the duplicate replies the
    // lines above just appended to it.
    this.wire = repairExchanges(this.wire);

    if (this.messages.length === 0) {
      const [promissione, git] = await Promise.all([
        readPromissione(this.opts.cwd),
        readGitContext(this.opts.cwd),
      ]);
      await this.record({
        role: "system",
        content: buildSystemPrompt({
          cwd: this.opts.cwd,
          tools: this.registry.list(),
          promissione,
          git,
        }),
      });
    }
    await this.record({ role: "user", content: task });

    const tools = this.registry.definitions();
    let usage: Usage | null = null;
    let turns = 0;

    while (turns < this.maxTurns) {
      if (signal?.aborted) return this.finish(turns, "aborted", usage);
      turns++;
      this.emit({ type: "turn", n: turns });
      await this.opts.daybook?.setTurns(turns);
      await this.maybeCompact();

      const turn = await this.opts.client.chat({
        model: this.opts.model,
        messages: this.wire,
        tools,
        signal,
        onText: (fragment) => this.emit({ type: "text", text: fragment }),
      });
      if (turn.usage) usage = turn.usage;

      await this.record({
        role: "assistant",
        content: turn.content || null,
        ...(turn.toolCalls.length > 0 ? { tool_calls: turn.toolCalls } : {}),
      });

      if (turn.toolCalls.length === 0) return this.finish(turns, "stop", usage);

      const results = await this.runToolCalls(turn.toolCalls);
      for (const result of results) await this.record(result);
    }

    return this.finish(turns, "max-turns", usage);
  }

  /** Fold older turns into a summary once the window is nearly full. */
  private async maybeCompact(): Promise<void> {
    const contextLimit = this.opts.contextLimit;
    if (!contextLimit) return;

    const options = { ...this.opts.ledger, contextLimit, ...(this.ctx.signal ? { signal: this.ctx.signal } : {}) };
    if (!shouldCompact(this.wire, options)) return;

    const tokens = estimateTokens(this.wire);
    // Compaction cannot shrink the conversation below the size of the recent
    // turns it keeps verbatim. When one of those is a large file, the trigger
    // stays tripped and a naive agent would spend a summarising call every
    // single turn to save nothing. So wait until the conversation has grown
    // meaningfully since the last attempt.
    if (this.compactedAt !== null && tokens < this.compactedAt * 1.2) return;

    const result = await compact(this.wire, this.opts.client, this.opts.model, options);
    if (result.summarised === 0 && result.elided === 0) {
      this.compactedAt = tokens;
      return;
    }

    this.compactedAt = result.after;
    this.wire = result.messages;
    this.emit({
      type: "ledger",
      before: result.before,
      after: result.after,
      summarised: result.summarised,
      elided: result.elided,
    });
  }

  /** Tokens currently being sent to the model, estimated. */
  get wireTokens(): number {
    return estimateTokens(this.wire);
  }

  /**
   * Read-only calls run together; anything that mutates runs one at a time.
   * Two parallel edits to the same file is a corrupted file.
   */
  private async runToolCalls(calls: ToolCall[]): Promise<Message[]> {
    const planned = calls.map((call) => ({ call, tool: this.registry.get(call.function.name) }));
    const readOnly = planned.filter((p) => p.tool && !p.tool.mutates);
    const mutating = planned.filter((p) => !p.tool || p.tool.mutates);

    const out = new Map<string, Message>();

    await Promise.all(
      readOnly.map(async ({ call, tool }) => {
        out.set(call.id, await this.runOne(call, tool!));
      }),
    );
    for (const { call, tool } of mutating) {
      // Ctrl-C stops the queue, not only the call in progress: the rest are
      // answered as not run, so the record stays a legal conversation.
      if (this.ctx.signal?.aborted) {
        out.set(call.id, { role: "tool", tool_call_id: call.id, name: call.function.name, content: INTERRUPTED });
        continue;
      }
      out.set(call.id, await this.runOne(call, tool));
    }

    // Keep the model's own ordering: it reasons about the sequence it asked for.
    return calls.map((c) => out.get(c.id)!).filter(Boolean);
  }

  /**
   * Every call gets exactly one reply, whatever goes wrong on the way: an
   * exception here used to escape after the request was recorded and leave
   * the ridotto unusable.
   */
  private async runOne(call: ToolCall, tool: Tool | undefined): Promise<Message> {
    try {
      return await this.runOneUnguarded(call, tool);
    } catch (err) {
      const msg = err instanceof ToolError ? err.toModel() : `Error: ${(err as Error).message}`;
      this.emit({ type: "tool-end", name: call.function.name, target: "", ok: false, result: msg });
      return { role: "tool", tool_call_id: call.id, name: call.function.name, content: msg };
    }
  }

  private async runOneUnguarded(call: ToolCall, tool: Tool | undefined): Promise<Message> {
    const reply = (content: string): Message => ({
      role: "tool",
      tool_call_id: call.id,
      name: call.function.name,
      content,
    });

    if (!tool) {
      return reply(`Error: no such tool "${call.function.name}"`);
    }

    let input: unknown;
    try {
      input = JSON.parse(call.function.arguments || "{}");
    } catch {
      return reply(
        `Error: arguments for ${tool.name} were not valid JSON.\nHint: send the arguments again as a single JSON object.`,
      );
    }

    const parsed = tool.schema.safeParse(input);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      return reply(`Error: invalid arguments for ${tool.name} — ${issues}`);
    }

    const { target, context } = this.targetOf(tool.name, parsed.data);
    this.emit({ type: "tool-start", name: tool.name, target, input: parsed.data });

    const decision = this.charter.decide(tool.name, target, context);
    this.emit({ type: "permission", name: tool.name, target, decision });

    if (decision === "deny") {
      const hard =
        this.charter.isDeniedAlways(tool.name, target) ||
        (context.realTarget !== undefined && this.charter.isDeniedAlways(tool.name, context.realTarget));
      const msg = hard
        ? `Error: ${tool.name} on "${target}" is permanently denied by the charter. Do not try again or work around it.`
        : `Error: ${tool.name} on "${target}" was denied.`;
      this.emit({ type: "tool-end", name: tool.name, target, ok: false, result: msg });
      return reply(msg);
    }

    if (decision === "ask") {
      const approve = this.opts.approve;
      const preview = await buildPreview(tool.name, parsed.data, this.opts.cwd);
      // An interrupt while the question is open counts as "no": the agent must
      // not sit waiting on a prompt the user has already walked away from.
      const ok = approve
        ? await unlessAborted(approve({ tool: tool.name, target, input: parsed.data, preview }), this.ctx.signal, false)
        : false;
      if (!ok) {
        const msg = `Error: the user did not approve ${tool.name} on "${target}". Ask them what to do instead.`;
        this.emit({ type: "tool-end", name: tool.name, target, ok: false, result: msg });
        return reply(msg);
      }
    }

    try {
      const result = await tool.execute(parsed.data, this.ctx);
      this.emit({ type: "tool-end", name: tool.name, target, ok: true, result });
      return reply(result);
    } catch (err) {
      // Tool failures are fed back to the model, never thrown up the stack:
      // a wrong path should cost one turn, not the whole session.
      const msg = err instanceof ToolError ? err.toModel() : `Error: ${(err as Error).message}`;
      this.emit({ type: "tool-end", name: tool.name, target, ok: false, result: msg });
      return reply(msg);
    }
  }

  /**
   * What the charter judges: the path as the model named it, plus where it
   * really leads. A path that throws while being resolved is left to the tool
   * to report, so the failure reaches the model as a tool error.
   */
  private targetOf(toolName: string, input: unknown): { target: string; context: DecideContext } {
    const data = input as Record<string, unknown>;
    if (toolName === "bash") return { target: String(data.command ?? ""), context: {} };
    // Somebody else's tool: all we know is what it was asked, so that is what
    // a rule matches and what "always" covers.
    if (!PATH_TOOLS.has(toolName)) return { target: JSON.stringify(data ?? {}), context: {} };
    const p = data.path;
    if (typeof p !== "string" || p === "") return { target: "", context: {} };
    const abs = resolvePath(this.opts.cwd, p);
    const real = realPath(abs);
    const target = displayPath(this.opts.cwd, abs);
    const realTarget = displayPath(this.realCwd, real);
    return {
      target,
      context: {
        ...(realTarget !== target ? { realTarget } : {}),
        outsideProject: !isInside(this.realCwd, real),
      },
    };
  }

  private finish(turns: number, reason: AgentResult["reason"], usage: Usage | null): AgentResult {
    this.emit({ type: "done", reason });
    const last = [...this.messages].reverse().find((m) => m.role === "assistant" && m.content);
    return {
      messages: this.messages,
      turns,
      reason,
      finalText: last?.content ?? "",
      usage,
    };
  }
}

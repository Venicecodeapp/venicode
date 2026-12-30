import { randomUUID } from "node:crypto";
import { DROPPED } from "@venicode/venice";
import type { AssistantTurn, ImagePart, Message, RetryNotice, ToolCall, VeniceClient, Usage } from "@venicode/venice";
import { LOOKING_TOOLS, ToolRegistry } from "./tools/registry.js";
import { ToolError, type Tool, type ToolContext } from "./tools/types.js";
import { displayPath, foldName, isInside, realPath, resolvePath } from "./tools/paths.js";
import { visible } from "./visible.js";
import { Charter, PATH_TOOLS, type Decision, type DecideContext } from "./charter.js";
import { buildSystemPrompt, readGitContext, readOverview, readPromissione } from "./prompt.js";
import { buildPreview, type Preview } from "./unmask.js";
import { gitLookProblem } from "./gitlook.js";
import { compact, fitWithin, headLength, shouldCompact, estimateTokens, SUMMARY_MARK, type CompactResult, type LedgerOptions } from "./ledger.js";
import type { Daybook } from "./daybook.js";
import { countUse, NOTHING_USED, type TokensUsed } from "./use.js";
import { withinImageLimit } from "./images.js";
import { addNote, CUT_OFF_NOTE, DROPPED_NOTE, EMPTY_NOTE, EXPLORE_NOTE, isOnlyNote, PLAN_NOTE, PLAN_OVER_NOTE, UNCHECKED_NOTE } from "./notes.js";
import { addressOf } from "./tools/fetch.js";
import { progress } from "./tools/todo.js";
import type { UndoResult } from "./changes.js";
import { INTERRUPTED, repairExchanges, unansweredCalls, unlessAborted } from "./exchanges.js";

/** Why venicode sent the model a message the user did not type. */
export type NudgeReason = "cut-off" | "dropped" | "empty" | "unchecked";

export type AgentEvent =
  | { type: "turn"; n: number }
  | { type: "text"; text: string }
  /** The model is reasoning and has nothing to show yet. Once per turn. */
  | { type: "thinking" }
  /** About to try the request again. Text streamed this turn will be sent anew. */
  | ({ type: "retry" } & RetryNotice)
  /** After each request: what the session has cost so far, when that is known. */
  | { type: "usage"; tokens: number; costUsd: number | null; balanceUsd: number | null; balanceDiem?: number; used?: TokensUsed }
  /** `label` is what to show where the target, which the rules go by, says too little. */
  | { type: "tool-start"; name: string; target: string; label?: string; input: unknown }
  | { type: "tool-end"; name: string; target: string; ok: boolean; result: string }
  | { type: "permission"; name: string; target: string; decision: Decision }
  | { type: "ledger"; before: number; after: number; summarised: number; elided: number }
  /** A helper looks at something; `question` is the target of the explore call that sent it. */
  | { type: "helper"; question: string; name: string; target: string }
  /** The model stopped too early, and venicode told it why it should go on. */
  | { type: "nudge"; why: NudgeReason }
  /** Something the user should know that is neither an answer nor an error. */
  | { type: "notice"; text: string }
  | { type: "done"; reason: StopReason };

/**
 * `cut-off`: the answer kept running into the model's length limit.
 * `filtered`: a content filter on the model's side ended it.
 * `budget`: the session has cost what the user said it may.
 */
export type StopReason = "stop" | "max-turns" | "aborted" | "cut-off" | "dropped" | "filtered" | "budget";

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
  /** In place of the instructions venicode writes itself. For tests and for embedding. */
  systemPrompt?: string;
  /**
   * Fold older turns once the conversation is this many tokens, however much
   * more the model would take. Every request sends the whole conversation
   * again, so on a model with a window of a million tokens a long session
   * would cost dollars a turn long before the window was full. Defaults to
   * DEFAULT_COMPACT_AT; Infinity leaves it to the window alone.
   */
  compactAt?: number;
  /** Pictures the model takes in one request. Older ones beyond that are left out. */
  maxImages?: number;
  /**
   * Lets Venice route a conversation to where its beginning is already in
   * memory. The same for every request of one session, and random: it should
   * say nothing about the project or the user.
   */
  cacheKey?: string;
  /** Told of every answer from Venice, for the agent that pays for this one. */
  onAnswer?: (turn: AssistantTurn) => Promise<void>;
  /** How hard the model should think, where it can be told. "high" otherwise, where the model has that level. */
  effort?: string;
  /**
   * What the session may cost in US dollars. No further request is made once
   * it has cost this much, and an answer that would run well past it is cut.
   */
  maxCostUsd?: number;
  /**
   * Ask the model once to run something when it changed code and wants to stop
   * without having done so.
   */
  checkWork?: boolean;
  /** Called when the charter says "ask". Returning false refuses the call. */
  approve?: (req: ApprovalRequest) => Promise<boolean>;
  onEvent?: (event: AgentEvent) => void;
  signal?: AbortSignal;
}

export interface RunOptions {
  signal?: AbortSignal;
  /** Look and think, but change nothing: the answer is a plan. */
  plan?: boolean;
  images?: ImagePart[];
}

export interface AgentResult {
  messages: Message[];
  turns: number;
  reason: StopReason;
  finalText: string;
  usage: Usage | null;
}

/** Turns a helper gets to answer its question. */
const HELPER_TURNS = 25;
/** How often in a row an answer may be carried on or asked for again. */
const MAX_CARRY_ON = 3;
/** The same call with the same result this often is a loop. */
const LOOP = 3;
/** Files that no test or build says anything about. */
const PROSE = /(?:\.(?:md|mdx|txt|rst|adoc)|(?:^|\/)(?:LICENSE|NOTICE|CHANGELOG))$/i;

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
  /**
   * What the model takes, in its own tokens. It starts as what the catalogue
   * says and shrinks when Venice refuses a request that should have fitted.
   */
  private window: number | undefined;
  /** Tokens the tool definitions add to every request. */
  private readonly toolTokens: number;
  /** Real tokens per estimated one, learnt from what Venice counted. */
  private tokenRatio = 1;
  /** Null until a request has had a known price. */
  private spentUsd: number | null;
  private readonly used: TokensUsed;
  /** The text of the last answer, whole where it came in pieces. */
  private answer = "";
  private planning = false;
  private readonly cacheKey: string;
  /** Code was written and nothing has been run since. */
  private unchecked = false;
  /** The user said no to a command, so running one is not to be asked for. */
  private commandRefused = false;
  /** The system prompt in use was written by this process, not read from a record. */
  private promptIsOurs = false;
  /** The question that is open, if any; the next one waits for it. */
  private asking: Promise<unknown> = Promise.resolve();
  /** How often each call has now given the result it last gave. */
  private repeats = new Map<string, { result: string; times: number }>();
  /** The project folder with symlinks resolved; "inside the project" is judged against this. */
  private readonly realCwd: string;

  constructor(private readonly opts: AgentOptions) {
    this.registry = opts.registry ?? new ToolRegistry();
    this.charter = opts.charter ?? new Charter();
    this.maxTurns = opts.maxTurns ?? 50;
    this.cacheKey = opts.cacheKey ?? randomUUID();
    this.messages = opts.daybook ? opts.daybook.messages : [];
    // A record from a process that was killed mid-tool may hold requests with
    // no replies; the provider would refuse every request after them.
    this.wire = repairExchanges(this.fromSavedLedger() ?? this.messages);
    this.realCwd = realPath(opts.cwd);
    this.window = opts.contextLimit;
    this.toolTokens = Math.ceil(JSON.stringify(this.registry.definitions()).length / 4);
    this.spentUsd = opts.daybook?.info.costUsd ?? null;
    this.used = { ...(opts.daybook?.info.used ?? NOTHING_USED) };
    this.ctx = {
      cwd: opts.cwd,
      readFiles: new Set<string>(),
      seen: new Map<string, string>(),
      signal: opts.signal,
      explore: (question) => this.explore(question),
      search: (query, limit) => this.opts.client.search(query, { limit, ...(this.ctx.signal ? { signal: this.ctx.signal } : {}) }),
      ...(opts.daybook ? { changes: opts.daybook.changes } : {}),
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

  /**
   * The record as it was last sent: its older part as the summary that was
   * made of it then. Without this a long session would be summarised again,
   * at full price, by every process that opens it.
   */
  private fromSavedLedger(): Message[] | null {
    const saved = this.opts.daybook?.ledger;
    const head = headLength(this.messages);
    if (!saved || saved.folded <= head || saved.folded > this.messages.length) return null;
    if (saved.after > 0) this.compactedAt = saved.after;
    return [...this.messages.slice(0, head), { role: "user", content: saved.summary }, ...this.messages.slice(saved.folded)];
  }

  /** Send the summary from now on, and note where in the record it ends. */
  private async takeUp(result: CompactResult, before: Message[]): Promise<void> {
    this.compactedAt = result.after;
    this.wire = result.messages;
    const daybook = this.opts.daybook;
    if (!daybook || result.summarised === 0) return;
    // The messages kept as they are sit at the end of the record too. They are
    // found there by what they are, not by counting: what is sent can differ
    // from the record by a reply that was mended in.
    const first = before.slice(before.length - result.kept).find((m) => this.messages.includes(m));
    const folded = first ? this.messages.indexOf(first) : this.messages.length;
    const summary = result.messages[headLength(result.messages)]?.content;
    if (summary?.startsWith(SUMMARY_MARK)) await daybook.saveLedger({ folded, summary, after: result.after });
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
  async run(task: string, runOpts: RunOptions = {}): Promise<AgentResult> {
    const signal = runOpts.signal ?? this.opts.signal;
    this.ctx.signal = signal;
    this.planning = runOpts.plan === true;
    this.unchecked = false;
    this.commandRefused = false;
    this.repeats.clear();
    this.answer = "";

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
      await this.record({ role: "system", content: await this.systemPrompt() });
    } else if (!this.promptIsOurs) {
      // A session that is being carried on. Its instructions are written
      // again rather than taken from the record: the project's own may have
      // changed since, the tools may differ, and a record that came with a
      // repository could hold instructions nobody here ever wrote.
      const fresh: Message = { role: "system", content: await this.systemPrompt() };
      this.wire = this.wire[0]?.role === "system" ? [fresh, ...this.wire.slice(1)] : [fresh, ...this.wire];
    }
    this.promptIsOurs = true;
    // Under the place of this request in the record, so that going back to it
    // can also put back what was changed from here on.
    this.opts.daybook?.changes.begin(task, this.messages.length);
    await this.record({
      role: "user",
      content: await this.withNotes(task),
      ...(runOpts.images?.length ? { images: runOpts.images } : {}),
    });

    // What the model is not offered it does not try; what it tries all the
    // same is refused when it does.
    const tools = this.registry.definitions().filter((t) => !this.planning || this.worksInPlan(t.function.name));
    let usage: Usage | null = null;
    let turns = 0;
    let carriedOn = 0;
    let askedToCheck = false;
    /** The answer so far was cut, and the next message goes on with it. */
    let unfinished = false;
    /** Requests Venice refused as too long, and that were sent again shorter. */
    let recovered = 0;

    while (turns < this.maxTurns) {
      if (signal?.aborted) return this.finish(turns, "aborted", usage);
      if (this.overBudget()) return this.finish(turns, "budget", usage);
      turns++;
      this.emit({ type: "turn", n: turns });
      await this.opts.daybook?.setTurns(turns);
      try {
        await this.maybeCompact();
      } catch (err) {
        if (signal?.aborted) return this.finish(turns, "aborted", usage);
        throw err;
      }

      const sent = this.outgoing();
      let thinking = false;
      /** What has been shown of this answer so far. */
      let shown = "";
      let turn: AssistantTurn;
      try {
        turn = await this.opts.client.chat({
          model: this.opts.model,
          messages: sent,
          tools,
          signal,
          cacheKey: this.cacheKey,
          keepFrom: WORTH_KEEPING,
          ...(this.moneyLeft() !== null ? { maxCostUsd: this.moneyLeft()! } : {}),
          ...(this.opts.effort !== undefined ? { effort: this.opts.effort } : {}),
          onText: (fragment) => {
            shown += fragment;
            this.emit({ type: "text", text: fragment });
          },
          onThinking: () => {
            if (!thinking) this.emit({ type: "thinking" });
            thinking = true;
          },
          onRetry: (notice) => {
            thinking = false;
            shown = "";
            this.emit({ type: "retry", ...notice });
          },
        });
      } catch (err) {
        // Stopped by the user while the answer was arriving. That is an end
        // like any other, and what they saw of the answer is on the record.
        if (signal?.aborted) {
          if (shown.trim()) await this.record({ role: "assistant", content: addNote(shown, INTERRUPTED_ANSWER_NOTE) });
          return this.finish(turns, "aborted", usage);
        }
        if (isOverflow(err) && recovered < MAX_RECOVERIES && (await this.shrinkAfterRefusal(estimateTokens(sent) + this.toolTokens))) {
          recovered++;
          continue;
        }
        // Venice cannot be reached any more. What came before that was shown,
        // and paid for, so the next message can go on from it.
        if (shown.trim()) await this.record({ role: "assistant", content: addNote(shown, LOST_ANSWER_NOTE) });
        throw err;
      }
      if (turn.usage) usage = turn.usage;
      this.learnRatio(turn.usage, estimateTokens(sent) + this.toolTokens);
      await this.account(turn);

      await this.record({
        role: "assistant",
        // An assistant message with nothing in it is refused by some providers.
        content: turn.content || (turn.toolCalls.length > 0 ? null : "(no answer)"),
        ...(turn.reasoning ? { reasoning_content: turn.reasoning } : {}),
        ...(turn.reasoningDetails ? { reasoning_details: turn.reasoningDetails } : {}),
        // Some models sign their thinking and want the signature back with the next request.
        ...(turn.thoughtSignature ? { thought_signature: turn.thoughtSignature } : {}),
        ...(turn.extraContent ? { extra_content: turn.extraContent } : {}),
        ...(turn.toolCalls.length > 0 ? { tool_calls: turn.toolCalls } : {}),
      });

      const dropped = turn.finishReason === DROPPED;
      const cutOff = turn.finishReason === "length" || dropped;
      if (turn.content) this.answer = (unfinished ? this.answer : "") + turn.content;
      unfinished = cutOff && turn.toolCalls.length === 0;
      if (turn.toolCalls.length > 0) {
        carriedOn = 0;
        const results = await this.runToolCalls(turn.toolCalls, cutOff);
        for (const result of results) await this.record(result);
        if (turn.outOfMoney) return this.finish(turns, "budget", usage);
        continue;
      }

      // No tool was asked for, which normally means the model is done. Three
      // cases look the same and are not.
      const empty = turn.content.trim() === "";
      if (turn.finishReason === "content_filter") return this.finish(turns, "filtered", usage);
      if (turn.outOfMoney) return this.finish(turns, "budget", usage);
      if (cutOff || empty) {
        if (++carriedOn > MAX_CARRY_ON) return this.finish(turns, dropped ? "dropped" : cutOff ? "cut-off" : "stop", usage);
        if (dropped) await this.nudge("dropped", DROPPED_NOTE);
        else if (cutOff) await this.nudge("cut-off", CUT_OFF_NOTE);
        else await this.nudge("empty", EMPTY_NOTE);
        continue;
      }
      if (this.opts.checkWork && this.unchecked && !this.commandRefused && !askedToCheck) {
        askedToCheck = true;
        await this.nudge("unchecked", UNCHECKED_NOTE);
        continue;
      }
      return this.finish(turns, "stop", usage);
    }

    return this.finish(turns, "max-turns", usage);
  }

  private async systemPrompt(): Promise<string> {
    if (this.opts.systemPrompt !== undefined) return this.opts.systemPrompt;
    const [promissione, git, overview] = await Promise.all([
      readPromissione(this.opts.cwd),
      readGitContext(this.opts.cwd),
      readOverview(this.opts.cwd),
    ]);
    return buildSystemPrompt({ cwd: this.opts.cwd, tools: this.registry.list(), promissione, git, overview });
  }

  private async nudge(why: NudgeReason, note: string): Promise<void> {
    this.emit({ type: "nudge", why });
    await this.record({ role: "user", content: addNote("", note) });
  }

  private async withNotes(task: string): Promise<string> {
    const undone = await this.opts.daybook?.takeNote();
    const before = this.messages.findLast((m) => m.role === "user" && !isOnlyNote(m.content));
    const planned = before?.content?.includes(PLAN_NOTE) ?? false;
    const notes = [undone, this.planning ? PLAN_NOTE : planned ? PLAN_OVER_NOTE : null];
    return notes.reduce<string>((text, note) => (note ? addNote(text, note) : text), task);
  }

  /**
   * A second agent that looks something up. It shares the model, the rules and
   * the bill, and nothing of the conversation. It cannot ask the user: what
   * would need a yes is refused, so that helpers can work side by side.
   */
  private async explore(question: string): Promise<string> {
    const { client, model, cwd, contextLimit, effort, ledger, compactAt } = this.opts;
    const helper = new Agent({
      client, model, cwd,
      charter: this.charter,
      registry: new ToolRegistry(LOOKING_TOOLS),
      maxTurns: HELPER_TURNS,
      ...(contextLimit !== undefined ? { contextLimit } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(ledger !== undefined ? { ledger } : {}),
      ...(compactAt !== undefined ? { compactAt } : {}),
      ...(this.moneyLeft() !== null ? { maxCostUsd: this.moneyLeft()! } : {}),
      ...(this.ctx.signal ? { signal: this.ctx.signal } : {}),
      onAnswer: (turn) => this.account(turn),
      onEvent: (event) => {
        if (event.type === "retry") this.emit(event);
        // What it reads goes to Venice like everything else, so it is shown.
        if (event.type === "tool-start") this.emit({ type: "helper", question, name: event.name, target: event.label ?? event.target });
      },
    });
    const { reason, finalText } = await helper.run(addNote(question, EXPLORE_NOTE));
    if (reason === "aborted") throw new ToolError("Interrupted");
    const answer = finalText || "(The helper gave no answer.)";
    if (reason === "stop") return answer;
    const why = reason === "budget" ? "reached the session's spending limit" : "ran out of turns";
    return `${answer}\n\n[The helper ${why}, so this may be only part of the answer.]`;
  }

  /**
   * Put a question to the user, one at a time. Reads run together, and two of
   * them can need a yes at once; the second question would take the place of
   * the first, which then nobody could answer.
   */
  private ask(request: ApprovalRequest): Promise<boolean> {
    const signal = this.ctx.signal;
    const answer = this.asking.then(() => (signal?.aborted ? false : (this.opts.approve?.(request) ?? false)));
    this.asking = answer.catch(() => undefined);
    // An interrupt while the question is open counts as "no": the agent must
    // not sit waiting on a prompt the user has already walked away from.
    return unlessAborted(answer, signal, false);
  }

  /** bash is offered in plan mode for the commands that only look. */
  private worksInPlan(name: string): boolean {
    return name === "bash" || this.registry.get(name)?.mutates === false;
  }

  /** Undo the last task's changes to files. Null when there is nothing on record. */
  async undo(): Promise<UndoResult | null> {
    const result = await this.opts.daybook?.undo();
    // What was read is no longer what is there.
    if (result) this.ctx.readFiles.clear();
    return result ?? null;
  }

  /** The messages as they are sent: without old reasoning, or more pictures than the model takes. */
  private outgoing(): Message[] {
    return withinImageLimit(withJoinedUsers(withValidCalls(withCurrentReasoning(this.wire))), this.opts.maxImages ?? Infinity);
  }

  /**
   * Four characters to a token is a guess that is well off for some languages
   * and some code. Guessing low would let a session grow past the window, and
   * from then on every request would be refused, so the guess is corrected by
   * what Venice counted. Small requests say too little to learn from.
   */
  private learnRatio(usage: Usage | null, estimated: number): void {
    if (!usage || estimated < 2_000 || usage.prompt_tokens <= 0) return;
    const seen = Math.min(4, Math.max(0.5, usage.prompt_tokens / estimated));
    // Up at once, down a step at a time: one request of unusually light text
    // must not talk the agent into believing the whole session is light.
    this.tokenRatio = Math.max(seen, this.tokenRatio * 0.9);
  }

  private async account(turn: AssistantTurn): Promise<void> {
    await this.opts.onAnswer?.(turn);
    if (typeof turn.costUsd === "number") {
      this.spentUsd = (this.spentUsd ?? 0) + turn.costUsd;
    }
    if (turn.usage) countUse(this.used, turn.usage);
    if (typeof turn.costUsd === "number" || turn.usage) await this.opts.daybook?.setCost(this.spentUsd, { ...this.used });
    if (turn.usage) {
      this.emit({
        type: "usage",
        tokens: turn.usage.prompt_tokens,
        costUsd: this.spentUsd,
        balanceUsd: turn.balanceUsd ?? null,
        ...(turn.balanceDiem !== undefined ? { balanceDiem: turn.balanceDiem } : {}),
        used: { ...this.used },
      });
    }
  }

  private overBudget(): boolean {
    const most = this.opts.maxCostUsd;
    return most !== undefined && this.spentUsd !== null && this.spentUsd >= most;
  }

  /** What is left of the spending limit in US dollars; null without one. */
  private moneyLeft(): number | null {
    const most = this.opts.maxCostUsd;
    return most === undefined ? null : Math.max(0, most - (this.spentUsd ?? 0));
  }

  /** The tokens this session has used so far, by kind. */
  get tokensUsed(): TokensUsed {
    return { ...this.used };
  }

  /** What this session has cost so far in US dollars; null when no price is known. */
  get costUsd(): number | null {
    return this.spentUsd;
  }

  /**
   * Fold older turns into a summary once the window is nearly full. True when
   * the conversation is shorter afterwards.
   */
  private async maybeCompact(force = false): Promise<boolean> {
    const window = this.room();
    if (!window) return false;
    // The ledger counts in estimated tokens, so it is given the room there is
    // for those: the window at the learnt ratio, less the tool definitions.
    const contextLimit = Math.max(1, Math.round(window / this.tokenRatio) - this.toolTokens);

    const options: LedgerOptions = {
      ...this.opts.ledger,
      contextLimit,
      ...(this.ctx.signal ? { signal: this.ctx.signal } : {}),
      onTurn: (turn) => this.account(turn),
      onRetry: (notice) => this.emit({ type: "retry", ...notice }),
    };
    if (!force && !shouldCompact(this.wire, options)) return false;

    const tokens = estimateTokens(this.wire);
    const fits = tokens <= contextLimit * STILL_FITS;
    // Compaction cannot shrink the conversation below the size of the recent
    // turns it keeps verbatim. When one of those is a large file, the trigger
    // stays tripped and a naive agent would spend a summarising call every
    // single turn to save nothing. So wait until the conversation has grown
    // meaningfully since the last attempt. Unless it no longer fits at all:
    // then waiting means a refused request, and every request after it.
    if (!force && this.compactedAt !== null && tokens < this.compactedAt * 1.2) {
      if (fits) return false;
      // It was folded a moment ago and still does not fit. Another summary
      // would fold the same turns again to save nothing, so only the largest
      // results are cut, which costs no request. When even that changes
      // nothing, what is left is as small as it gets.
      const trigger = Math.floor(contextLimit * (this.opts.ledger?.triggerRatio ?? 0.75));
      const cut = fitWithin(this.wire, trigger);
      if (cut.elided === 0) return false;
      await this.takeUp({ messages: cut.messages, before: tokens, after: estimateTokens(cut.messages), summarised: 0, elided: cut.elided, kept: 0 }, this.wire);
      this.emit({ type: "ledger", before: tokens, after: estimateTokens(cut.messages), summarised: 0, elided: cut.elided });
      return true;
    }

    let result: CompactResult;
    try {
      result = await compact(this.wire, this.opts.client, this.opts.model, options);
    } catch (err) {
      if (this.ctx.signal?.aborted) throw err;
      // The summary is a convenience and the request for it can fail like
      // any other. The task is not lost with it: it goes on as it is while it
      // fits, and with its largest results cut down when it does not.
      const trigger = Math.floor(contextLimit * (this.opts.ledger?.triggerRatio ?? 0.75));
      const cut = fits && !force ? { messages: this.wire, elided: 0 } : fitWithin(this.wire, trigger);
      this.emit({
        type: "notice",
        text:
          `The older turns could not be summarised: ${(err as Error).message} ` +
          (cut.elided > 0 ? "The largest tool results were cut down instead." : "The conversation goes on as it is."),
      });
      result = { messages: cut.messages, before: tokens, after: estimateTokens(cut.messages), summarised: 0, elided: cut.elided, kept: 0 };
    }
    if (result.summarised === 0 && result.elided === 0) {
      this.compactedAt = tokens;
      return false;
    }

    await this.takeUp(result, this.wire);
    this.emit({
      type: "ledger",
      before: result.before,
      after: result.after,
      summarised: result.summarised,
      elided: result.elided,
    });
    return true;
  }

  /**
   * The size the conversation is kept within: the model's window, or the
   * smaller size at which folding is cheaper than sending it all each turn.
   * Undefined when neither is known.
   */
  private room(): number | undefined {
    const ceiling = this.opts.compactAt ?? DEFAULT_COMPACT_AT;
    const ratio = this.opts.ledger?.triggerRatio ?? 0.75;
    // The trigger is a share of the room, so the room is that much larger than the ceiling.
    const byCost = Number.isFinite(ceiling) && ceiling > 0 ? Math.round(ceiling / ratio) : undefined;
    if (this.window === undefined) return byCost;
    return byCost === undefined ? this.window : Math.min(this.window, byCost);
  }

  /**
   * Venice refused a request as longer than the model takes, though by our
   * count it fitted. The count was wrong, or the model takes less than the
   * catalogue says. Either way the answer is the same: believe in a smaller
   * window and send less. True when there is now less to send.
   */
  private async shrinkAfterRefusal(estimated: number): Promise<boolean> {
    const sent = Math.round(estimated * this.tokenRatio);
    this.window = Math.max(1_000, Math.round(Math.min(this.window ?? Infinity, sent) * 0.85));
    const shorter = await this.maybeCompact(true);
    if (shorter) this.emit({ type: "notice", text: "Venice refused the request as too long for the model, so older turns were folded and it was sent again." });
    return shorter;
  }

  /**
   * Fold the older turns into a summary now, whatever the window says: before
   * a new subject, or to make a long session cheaper. Null when there is
   * nothing old enough to fold.
   */
  async compactNow(signal?: AbortSignal): Promise<{ before: number; after: number; summarised: number } | null> {
    // Without a known window, pieces of a size every current model takes.
    const window = this.room() ?? 64_000;
    const result = await compact(this.wire, this.opts.client, this.opts.model, {
      ...this.opts.ledger,
      contextLimit: Math.max(1, Math.round(window / this.tokenRatio) - this.toolTokens),
      ...(signal ? { signal } : {}),
      onTurn: (turn) => this.account(turn),
      onRetry: (notice) => this.emit({ type: "retry", ...notice }),
    });
    if (result.emptySummary) throw new Error("The model answered the request for a summary with nothing, so the conversation was left as it is.");
    if (result.summarised === 0) return null;
    await this.takeUp(result, this.wire);
    return { before: result.before, after: result.after, summarised: result.summarised };
  }

  /** Tokens each request carries, estimated. */
  get wireTokens(): number {
    if (this.wire.length === 0) return 0;
    return Math.round((estimateTokens(this.outgoing()) + this.toolTokens) * this.tokenRatio);
  }

  /** Whether older turns are being sent as a summary. */
  get compacted(): boolean {
    return this.wire.some((m) => m.role === "user" && m.content?.startsWith(SUMMARY_MARK));
  }

  /**
   * The calls of one turn, in the order the model asked for them.
   *
   * Calls that only look run together while they follow one another; anything
   * that changes something runs alone, in its place. "Edit the file, then read
   * it back" must read the edited file, and two edits at once is a corrupted
   * file.
   */
  private async runToolCalls(calls: ToolCall[], cutOff: boolean): Promise<Message[]> {
    const out = new Map<string, Message>();
    const interrupted = (call: ToolCall): Message => ({ role: "tool", tool_call_id: call.id, name: call.function.name, content: INTERRUPTED });

    for (let i = 0; i < calls.length; ) {
      // Ctrl-C stops the queue, not only the call in progress: the rest are
      // answered as not run, so the record stays a legal conversation.
      if (this.ctx.signal?.aborted) {
        out.set(calls[i]!.id, interrupted(calls[i]!));
        i++;
        continue;
      }
      const tool = this.registry.get(calls[i]!.function.name);
      if (!tool || tool.mutates) {
        out.set(calls[i]!.id, await this.runOne(calls[i]!, tool, cutOff));
        i++;
        continue;
      }
      // A run of calls that only look.
      let end = i;
      while (end < calls.length && this.registry.get(calls[end]!.function.name)?.mutates === false) end++;
      await Promise.all(
        calls.slice(i, end).map(async (call) => {
          out.set(call.id, await this.runOne(call, this.registry.get(call.function.name), cutOff));
        }),
      );
      i = end;
    }

    // Keep the model's own ordering: it reasons about the sequence it asked for.
    return calls.map((call) => this.pointOutLoop(call, out.get(call.id)!));
  }

  /** A model that repeats a call word for word and gets the same back is stuck. */
  private pointOutLoop(call: ToolCall, reply: Message): Message {
    const key = `${call.function.name} ${call.function.arguments}`;
    const result = reply.content ?? "";
    const before = this.repeats.get(key);
    const times = before?.result === result ? before.times + 1 : 1;
    this.repeats.set(key, { result, times });
    if (times < LOOP) return reply;
    return {
      ...reply,
      content: addNote(
        result,
        `This exact call has now given this exact result ${times} times. Doing it again will not change that. ` +
          "Try a different way, or tell the user what is in the way.",
      ),
    };
  }

  /**
   * Every call gets exactly one reply, whatever goes wrong on the way: an
   * exception here used to escape after the request was recorded and leave
   * the ridotto unusable.
   */
  private async runOne(call: ToolCall, tool: Tool | undefined, cutOff: boolean): Promise<Message> {
    try {
      return await this.runOneUnguarded(call, tool, cutOff);
    } catch (err) {
      const msg = err instanceof ToolError ? err.toModel() : `Error: ${(err as Error).message}`;
      this.emit({ type: "tool-end", name: call.function.name, target: "", ok: false, result: msg });
      return { role: "tool", tool_call_id: call.id, name: call.function.name, content: msg };
    }
  }

  private async runOneUnguarded(call: ToolCall, tool: Tool | undefined, cutOff: boolean): Promise<Message> {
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
      if (cutOff) {
        return reply(
          `Error: your message was cut off at the length limit before the arguments for ${tool.name} were complete, so nothing was done.\n` +
            "Hint: do it in smaller steps. For a long file, write the first part and add the rest with edit.",
        );
      }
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
    if (tool.name === "bash" && this.charter.onlyLooks(target)) {
      const unsafeLook = await gitLookProblem(this.opts.cwd, target);
      if (unsafeLook) context.unsafeLook = unsafeLook;
    }
    /** A command that looks and changes nothing, here as well as in general. */
    const onlyLooks = tool.name === "bash" && this.charter.onlyLooks(target) && !context.unsafeLook;
    const label = searchLabel(tool.name, target, parsed.data);
    this.emit({ type: "tool-start", name: tool.name, target, ...(label ? { label } : {}), input: parsed.data });

    if (this.planning && tool.mutates && !onlyLooks) {
      this.emit({ type: "permission", name: tool.name, target, decision: "deny" });
      const msg =
        `Error: plan mode is on, so ${tool.name} did not run.\n` +
        `Hint: use read, grep and glob, or a plain git status, git diff, git log or ls. Then answer with the plan.`;
      this.emit({ type: "tool-end", name: tool.name, target, ok: false, result: msg });
      return reply(msg);
    }

    const decision = this.charter.decide(tool.name, target, context);
    this.emit({ type: "permission", name: tool.name, target, decision });

    if (decision === "deny") {
      if (tool.name === "bash") this.commandRefused = true;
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
      const preview = await buildPreview(tool.name, parsed.data, this.opts.cwd);
      // Said with the question, or it would look like venicode forgot its own rules.
      if (context.unsafeLook) preview.body = `${preview.body}\n\n${context.unsafeLook}`;
      preview.title += whereItLands(target, context);
      const ok = await this.ask({ tool: tool.name, target, input: parsed.data, preview });
      if (!ok) {
        if (tool.name === "bash") this.commandRefused = true;
        const msg = this.opts.approve
          ? `Error: the user did not approve ${tool.name} on "${target}". Ask them what to do instead.`
          : `Error: ${tool.name} on "${target}" needs the user's approval, and there is nobody to ask here. Go on without it and say so.`;
        this.emit({ type: "tool-end", name: tool.name, target, ok: false, result: msg });
        return reply(msg);
      }
    }

    try {
      const execute = (): Promise<string> => tool.execute(parsed.data, this.ctx);
      // Files are recorded one by one as they are written. What a command or
      // somebody else's tool changes, nobody can say.
      const unknown = tool.mutates && !PATH_TOOLS.has(tool.name) && !onlyLooks;
      const changes = this.opts.daybook?.changes;
      const result = await (unknown && changes ? changes.around(execute) : execute());
      if (tool.name === "bash" && !onlyLooks) this.unchecked = false;
      if (tool.name === "write" || tool.name === "edit" || tool.name === "notebook") {
        if (!PROSE.test(target)) this.unchecked = true;
        // Running the same test after a change is not going round in circles.
        this.repeats.clear();
      }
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
    if (toolName === "explore") return { target: String(data.task ?? ""), context: {} };
    if (toolName === "fetch") return { target: addressOf(data.url), context: {} };
    if (toolName === "search") return { target: String(data.query ?? "").trim(), context: {} };
    if (toolName === "todo") return { target: progress(data), context: {} };
    if (toolName === "process") return { target: [data.action, data.id].filter(Boolean).join(" "), context: {} };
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
      // An answer that came in pieces is given whole.
      finalText: (reason === "aborted" ? "" : this.answer) || (last?.content ?? ""),
      usage,
    };
  }
}

/** Tokens at which older turns are folded, when the model's window would allow far more. */
export const DEFAULT_COMPACT_AT = 200_000;

/** Above this share of the window a request is as good as refused. */
const STILL_FITS = 0.95;
/** How often one task may be sent again shorter before the refusal is passed on. */
const MAX_RECOVERIES = 3;
const INTERRUPTED_ANSWER_NOTE = "The user stopped this answer here.";
const LOST_ANSWER_NOTE = "The connection was lost here, before the answer was finished.";
/** Characters of an answer that make it worth going on with; a shorter one is asked for again. */
const WORTH_KEEPING = 400;

function isOverflow(err: unknown): boolean {
  return (err as { isContextOverflow?: boolean } | null)?.isContextOverflow === true;
}

/**
 * What an approval adds when the name asked for is not the file that changes.
 *
 * A project can ship a link called docs/notes.txt that points at a file in
 * the home folder. The question would name the harmless path and the write
 * would land on the other one, so the question names both.
 */
function whereItLands(target: string, context: DecideContext): string {
  // The disk's own spelling of the same name (README.MD for README.md) is not a link.
  const linked = context.realTarget !== undefined && foldName(context.realTarget) !== foldName(target);
  const outside = context.outsideProject === true ? " (outside the project)" : "";
  return linked ? ` → ${visible(context.realTarget!)}${outside}` : outside;
}

/**
 * A reasoning model may need its own thinking back while it works through the
 * tool calls of one request. Once that request is answered it is dead weight
 * that would be paid for on every later turn, so it is left out from then on.
 */
function withCurrentReasoning(messages: Message[]): Message[] {
  const current = messages.findLastIndex((m) => m.role === "user" && !isOnlyNote(m.content));
  return messages.map((message, i) => {
    if (i > current || (!message.reasoning_content && !message.reasoning_details)) return message;
    const { reasoning_content: _text, reasoning_details: _details, ...rest } = message;
    return rest;
  });
}

/**
 * A call that was cut off holds half a JSON object. The model has been told;
 * sent back as it is, some providers would refuse this and every later request.
 */
function withValidCalls(messages: Message[]): Message[] {
  return messages.map((message) => {
    if (!message.tool_calls?.some((call) => !isJson(call.function.arguments))) return message;
    const tool_calls = message.tool_calls.map((call) =>
      isJson(call.function.arguments) ? call : { ...call, function: { ...call.function, arguments: "{}" } },
    );
    return { ...message, tool_calls };
  });
}

/**
 * Two user messages in a row are refused by some models' chat templates. A
 * summary stands right after the first request, and an interrupted task is
 * followed by the next one, so neighbours go out as one message.
 */
function withJoinedUsers(messages: Message[]): Message[] {
  const out: Message[] = [];
  for (const message of messages) {
    const last = out.at(-1);
    if (message.role !== "user" || last?.role !== "user") {
      out.push(message);
      continue;
    }
    const images = [...(last.images ?? []), ...(message.images ?? [])];
    out[out.length - 1] = {
      ...last,
      content: [last.content, message.content].filter(Boolean).join("\n\n"),
      ...(images.length > 0 ? { images } : {}),
    };
  }
  return out;
}

/** A search is about what it looks for; where is only worth saying when it is not everywhere. */
function searchLabel(name: string, where: string, input: unknown): string | null {
  if (name !== "grep" && name !== "glob") return null;
  const { pattern } = input as { pattern: string };
  return where && where !== "." ? `${pattern} in ${where}` : pattern;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

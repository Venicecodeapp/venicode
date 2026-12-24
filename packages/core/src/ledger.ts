import type { AssistantTurn, Message, RetryNotice, VeniceClient } from "@venicode/venice";
import { isOnlyNote } from "./notes.js";

export interface LedgerOptions {
  /** The model's context window, in tokens. */
  contextLimit: number;
  /** Compact once the conversation passes this share of the window. */
  triggerRatio?: number;
  /** How many of the most recent messages survive verbatim. */
  keepRecent?: number;
  /** Stops the summarising requests along with the run. */
  signal?: AbortSignal;
  /** Told about each summarising request, so its cost is counted too. */
  onTurn?: (turn: AssistantTurn) => Promise<void> | void;
  onRetry?: (notice: RetryNotice) => void;
}

/** Roughly what a picture costs; models differ, and none publishes a formula. */
const TOKENS_PER_IMAGE = 1_500;

const DEFAULTS = { triggerRatio: 0.75, keepRecent: 8 };

/**
 * Rough token estimate: ~4 characters per token.
 *
 * Deliberately approximate. An exact count needs the model's tokenizer, which
 * differs per model and would mean another dependency and another network
 * call; being 15% out only moves when compaction happens, and compacting a
 * little early is far cheaper than overflowing the window mid-task.
 */
export function estimateTokens(messages: Message[]): number {
  let chars = 0;
  for (const message of messages) {
    chars += (message.content ?? "").length;
    for (const call of message.tool_calls ?? []) {
      chars += call.function.name.length + call.function.arguments.length;
    }
    chars += (message.reasoning_content ?? "").length;
    if (message.reasoning_details) chars += JSON.stringify(message.reasoning_details).length;
    chars += (message.images?.length ?? 0) * TOKENS_PER_IMAGE * 4;
    chars += 16; // role, ids and envelope
  }
  return Math.ceil(chars / 4);
}

export function shouldCompact(messages: Message[], opts: LedgerOptions): boolean {
  const ratio = opts.triggerRatio ?? DEFAULTS.triggerRatio;
  return estimateTokens(messages) > opts.contextLimit * ratio;
}

/**
 * Choose where the verbatim tail starts.
 *
 * The cut may never orphan a tool exchange: an assistant message carrying
 * `tool_calls` must keep its `tool` replies, and a `tool` message must keep the
 * assistant that asked for it. Providers reject a conversation where those are
 * split, so the boundary walks forward to the next clean start.
 */
export function findCutPoint(messages: Message[], keepRecent: number, floor?: number): number {
  const first = floor ?? (messages[0]?.role === "system" ? 1 : 0);
  const start = Math.max(first, messages.length - keepRecent);
  let cut = start;

  while (cut < messages.length) {
    const message = messages[cut]!;
    // A tool reply at the head of the tail has lost the assistant that asked
    // for it. An assistant *asking* for tools is a fine place to start: its
    // replies are later in the array and come with it — unless it is the last
    // message, in which case the replies have not been recorded yet.
    const orphanToolReply = message.role === "tool";
    const unansweredRequest =
      message.role === "assistant" &&
      (message.tool_calls?.length ?? 0) > 0 &&
      cut === messages.length - 1;
    if (!orphanToolReply && !unansweredRequest) break;
    cut++;
  }

  // Walking forward through one big batch of tool replies (eight parallel
  // reads) can reach the end and leave no tail at all: the model would lose
  // the very results it just asked for. Then pull the cut back instead, to
  // the assistant that asked, and keep the whole exchange.
  if (cut === messages.length && messages[start]?.role === "tool") {
    let back = start;
    while (back > first && messages[back]?.role === "tool") back--;
    if (messages[back]?.role === "assistant" && (messages[back]?.tool_calls?.length ?? 0) > 0) return back;
  }
  return cut;
}

export interface CompactResult {
  messages: Message[];
  before: number;
  after: number;
  summarised: number;
  /** Tool results that were too large to keep whole. */
  elided: number;
  /** How many of the last messages were kept as they are; 0 when nothing was summarised. */
  kept: number;
  /** The model answered the request for a summary with nothing, so nothing was folded. */
  emptySummary?: true;
}

/**
 * Where the part that is never folded ends: the system prompt and the first
 * request. Losing the sentence that said what to do cannot be made up for.
 */
export function headLength(messages: Message[]): number {
  const start = messages[0]?.role === "system" ? 1 : 0;
  return messages[start]?.role === "user" ? start + 1 : start;
}

/**
 * No single tool result may hold more than this share of the window.
 *
 * Summarising by position cannot help here: one `read` of a 7000-token file is
 * a single recent message, so every positional rule keeps it and the window
 * stays over the trigger. The output is cut to its first part, which is the
 * useful end of a file or a log, with a note saying how to get the rest.
 */
const TOOL_SHARE = 0.5;

export function elideHugeToolResults(
  messages: Message[],
  contextLimit: number,
): { messages: Message[]; elided: number } {
  const cap = Math.max(1, Math.floor(contextLimit * TOOL_SHARE));
  let elided = 0;

  const out = messages.map((message) => {
    if (message.role !== "tool" || !message.content) return message;
    if (estimateTokens([message]) <= cap) return message;

    elided++;
    const keepChars = cap * 4;
    const dropped = Math.round((message.content.length - keepChars) / 4);
    return {
      ...message,
      content:
        `${message.content.slice(0, keepChars)}\n\n` +
        `[... ${dropped.toLocaleString()} tokens of this output were dropped by the ledger. ` +
        `Read it again with offset and limit if you need the rest.]`,
    };
  });

  return { messages: out, elided };
}

/** Prefix that marks a message the ledger wrote, so it is never taken for the user's own words. */
export const SUMMARY_MARK = "[Earlier in this session, summarised]";

/**
 * The newest message the user actually typed. On a long or resumed session
 * that is the task in hand, and it must reach the model word for word — a
 * paraphrase of "rename it to fooBar, not foo_bar" is how the wrong thing
 * gets built.
 */
function latestRequest(messages: Message[], from: number, to: number): number {
  for (let i = to - 1; i >= from; i--) {
    const m = messages[i]!;
    if (m.role === "user" && !isOnlyNote(m.content) && !(m.content ?? "").startsWith(SUMMARY_MARK)) return i;
  }
  return -1;
}

/**
 * One summarising request may hold this share of the window, leaving room for
 * the summary so far and the answer. Small windows get a little more, so they
 * are not split into dozens of requests, but never more than they can take.
 */
const CHUNK_SHARE = 0.4;
const MIN_CHUNK_TOKENS = 4_000;
const MAX_CHUNK_SHARE = 0.6;

function renderForSummary(message: Message, capChars: number): string {
  let text: string;
  if (message.role === "tool") {
    text = `TOOL RESULT:\n${message.content ?? ""}`;
  } else if (message.role === "assistant") {
    const calls = (message.tool_calls ?? []).map((c) => `-> ${c.function.name}(${c.function.arguments})`);
    text = `ASSISTANT:\n${[message.content ?? "", ...calls].filter(Boolean).join("\n")}`;
  } else {
    const pictures = (message.images ?? []).map((image) => `\n[picture: ${image.name}]`).join("");
    text = `${message.role.toUpperCase()}:\n${message.content ?? ""}${pictures}`;
  }
  if (text.length <= capChars) return text;
  return `${text.slice(0, capChars)}\n[... ${(text.length - capChars).toLocaleString()} characters left out of the summary]`;
}

/**
 * The part of the conversation being folded, as plain text in pieces that
 * each fit one request.
 *
 * Plain text rather than the messages themselves: a piece may begin in the
 * middle of a tool exchange, which the API would reject as a conversation,
 * but is perfectly readable as a transcript.
 */
export function chunkForSummary(messages: Message[], contextLimit: number): string[] {
  const tokens = Math.max(
    Math.floor(contextLimit * CHUNK_SHARE),
    Math.min(MIN_CHUNK_TOKENS, Math.floor(contextLimit * MAX_CHUNK_SHARE)),
  );
  const budget = Math.max(1, tokens) * 4;
  const chunks: string[] = [];
  let current = "";
  for (const message of messages) {
    // No one message takes more than three quarters of a piece, so a huge
    // file read still leaves room for the exchange around it.
    const text = renderForSummary(message, Math.floor(budget * 0.75));
    if (current && current.length + text.length + 2 > budget) {
      chunks.push(current);
      current = "";
    }
    current = current ? `${current}\n\n${text}` : text;
  }
  if (current) chunks.push(current);
  return chunks;
}

const SUMMARY_PROMPT = [
  "Summarise the conversation so far for your own future reference.",
  "You are about to lose the detail, so keep what you would need to continue.",
  "",
  "Write four short sections, no preamble:",
  "FILES — paths touched and what changed in each",
  "DECISIONS — choices made and why",
  "OPEN — what is still not done",
  "FAILED — approaches already tried that did not work, so they are not repeated",
].join("\n");

/**
 * daybook -> ledger.
 *
 * The full record stays on disk; what goes to the model becomes the system
 * prompt, a structured summary of everything older, and the recent turns
 * verbatim.
 */
export async function compact(
  messages: Message[],
  client: VeniceClient,
  model: string,
  opts: LedgerOptions,
): Promise<CompactResult> {
  const before = estimateTokens(messages);
  // The task itself is never folded away. Everything else can be summarised
  // and still leave the agent able to continue.
  const anchor = headLength(messages);

  let keepRecent = opts.keepRecent ?? DEFAULTS.keepRecent;
  let cut = findCutPoint(messages, keepRecent, anchor);

  // Keeping a fixed number of recent messages assumes they are roughly the
  // same size. A conversation of six messages, one of which is a 7000-token
  // file, breaks that assumption: the positional rule folds nothing and the
  // window overflows anyway. So when the trigger has fired and nothing can be
  // folded, keep less until something can be.
  while (cut <= anchor && keepRecent > 1) {
    keepRecent = Math.floor(keepRecent / 2);
    cut = findCutPoint(messages, keepRecent, anchor);
  }

  const head = messages.slice(0, anchor);
  const middle = messages.slice(anchor, cut);
  const tail = messages.slice(cut);

  if (middle.length === 0) {
    // Nothing old enough to summarise, but a single huge result may still be
    // what is filling the window.
    const trimmed = elideHugeToolResults(messages, opts.contextLimit);
    return {
      messages: trimmed.elided > 0 ? trimmed.messages : messages,
      before,
      after: trimmed.elided > 0 ? estimateTokens(trimmed.messages) : before,
      summarised: 0,
      elided: trimmed.elided,
      kept: 0,
    };
  }

  // A resumed session can be many times the window. Summarise it a piece at a
  // time, each request carrying the summary so far, so no single request is
  // larger than the window it is trying to save.
  let summaryText = "";
  for (const chunk of chunkForSummary(middle, opts.contextLimit)) {
    const intro = summaryText
      ? `Your summary of the session up to this point:\n\n${summaryText}\n\nWhat happened after that:\n\n`
      : "The session so far:\n\n";
    const turn = await client.chat({
      model,
      messages: [{ role: "user", content: `${intro}${chunk}\n\n---\n\n${SUMMARY_PROMPT}` }],
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.onRetry ? { onRetry: opts.onRetry } : {}),
    });
    await opts.onTurn?.(turn);
    // A summary that says nothing would stand in for everything it was made
    // of. The conversation stays as it is instead; it can be tried again later.
    if (!turn.content.trim()) {
      const trimmed = elideHugeToolResults(messages, opts.contextLimit);
      return {
        messages: trimmed.elided > 0 ? trimmed.messages : messages,
        before,
        after: trimmed.elided > 0 ? estimateTokens(trimmed.messages) : before,
        summarised: 0,
        elided: trimmed.elided,
        kept: 0,
        emptySummary: true,
      };
    }
    summaryText = turn.content;
  }

  const request = latestRequest(messages, anchor, cut);
  const pinned =
    request >= 0
      ? `\n\n[What the user asked for most recently, word for word]\n\n${messages[request]!.content ?? ""}`
      : "";
  const summary: Message = {
    role: "user",
    content: `${SUMMARY_MARK}\n\n${summaryText}${pinned}`,
  };
  // The tail is kept verbatim, so a huge result inside it is trimmed rather
  // than left to defeat the whole exercise.
  const trimmed = elideHugeToolResults([...head, summary, ...tail], opts.contextLimit);

  return {
    messages: trimmed.messages,
    before,
    after: estimateTokens(trimmed.messages),
    summarised: middle.length,
    elided: trimmed.elided,
    kept: tail.length,
  };
}

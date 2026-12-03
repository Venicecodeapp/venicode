import type { Message, VeniceClient } from "@bauta/venice";

export interface LedgerOptions {
  /** The model's context window, in tokens. */
  contextLimit: number;
  /** Compact once the conversation passes this share of the window. */
  triggerRatio?: number;
  /** How many of the most recent messages survive verbatim. */
  keepRecent?: number;
}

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
  let cut = Math.max(first, messages.length - keepRecent);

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
  return cut;
}

export interface CompactResult {
  messages: Message[];
  before: number;
  after: number;
  summarised: number;
  /** Tool results that were too large to keep whole. */
  elided: number;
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
  const hasSystem = messages[0]?.role === "system";
  const start = hasSystem ? 1 : 0;

  // The task itself is never folded away. Everything else can be summarised
  // and still leave the agent able to continue; losing the sentence that said
  // what to do cannot.
  const anchor = messages[start]?.role === "user" ? start + 1 : start;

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
    };
  }

  const turn = await client.chat({
    model,
    messages: [
      ...middle,
      { role: "user", content: SUMMARY_PROMPT },
    ],
  });

  const summary: Message = {
    role: "user",
    content: `[Earlier in this session, summarised]\n\n${turn.content}`,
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
  };
}

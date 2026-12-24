import type { AssistantTurn, ChatChunk, ToolCall, Usage } from "./types.js";
import { VeniceHttpError, VeniceStreamError } from "./errors.js";
import { ThinkSplitter } from "./think.js";

/**
 * Turn a byte stream of Server-Sent Events into parsed chunks.
 *
 * Handles the two things that break naive implementations:
 *  - a JSON object split across two network reads
 *  - `data: [DONE]`, which is not JSON
 */
export async function* parseSSE(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<ChatChunk, boolean> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // SSE events are separated by a blank line. Keep the trailing
      // partial event in the buffer until its terminator arrives.
      let sep: number;
      while ((sep = indexOfEventEnd(buffer)) !== -1) {
        const raw = buffer.slice(0, sep);
        buffer = buffer.slice(sep).replace(/^(\r?\n){1,2}/, "");
        const chunk = parseEvent(raw);
        if (chunk === "done") return true;
        if (chunk) yield chunk;
      }
    }
    // Flush whatever is left (servers that omit the final blank line).
    const tail = parseEvent(buffer);
    if (tail === "done") return true;
    if (tail) yield tail;
    // The body ended without [DONE]. The caller decides whether that is a
    // finished turn (a finish_reason arrived) or a dropped connection.
    return false;
  } finally {
    reader.releaseLock();
  }
}

function indexOfEventEnd(buf: string): number {
  const a = buf.indexOf("\n\n");
  const b = buf.indexOf("\r\n\r\n");
  if (a === -1) return b;
  if (b === -1) return a;
  return Math.min(a, b);
}

function parseEvent(raw: string): ChatChunk | "done" | null {
  const data = raw
    .split(/\r?\n/)
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .join("");

  if (!data) return null;
  if (data === "[DONE]") return "done";
  try {
    return JSON.parse(data) as ChatChunk;
  } catch (err) {
    // A malformed chunk is a bug worth surfacing, not something to skip:
    // silently dropping it loses tool-call arguments and the model then
    // looks like it "forgot" what it was doing.
    throw new VeniceStreamError(`Malformed SSE payload: ${data.slice(0, 200)}`, err);
  }
}

type CallDelta = NonNullable<NonNullable<NonNullable<ChatChunk["choices"]>[number]["delta"]>["tool_calls"]>[number];

interface PartialCall {
  id: string;
  name: string;
  args: string;
  announced: boolean;
  signature?: string;
  extra?: Record<string, unknown>;
}

/**
 * Accumulates streaming deltas into one finished assistant turn.
 *
 * Tool calls arrive fragmented: `id` and `name` usually come in the first
 * delta for an index, then `arguments` dribbles in as JSON string pieces
 * across many chunks. They must be concatenated by index, never by order
 * of arrival and never parsed until the stream ends.
 */
export class StreamAccumulator {
  private text = "";
  private calls = new Map<number, PartialCall>();
  /** The call that the last fragment went to, for fragments that do not say. */
  private latest = 0;
  private finish: string | null = null;
  private tokenUsage: Usage | null = null;
  private costUsd: number | null = null;
  private thought = "";
  private details: Record<string, unknown>[] = [];
  private signature: string | undefined;
  private extra: Record<string, unknown> | undefined;
  private readonly content: ThinkSplitter;

  constructor(
    private readonly onText?: (fragment: string) => void,
    private readonly onToolCallStart?: (name: string, index: number) => void,
    private readonly onThinking?: (fragment: string) => void,
  ) {
    this.content = new ThinkSplitter(
      (fragment) => this.addThought(fragment),
      (fragment) => {
        this.text += fragment;
        this.onText?.(fragment);
      },
    );
  }

  push(chunk: ChatChunk): void {
    // An error sent inside a 200 stream is still an error. Treating it as an
    // empty turn would end the task as if the model had nothing more to say.
    if (chunk.error) throw VeniceHttpError.fromEvent(chunk);
    if (chunk.usage) this.tokenUsage = chunk.usage;
    if (chunk.cost) this.addCost(chunk.cost);

    const choice = chunk.choices?.[0];
    if (!choice) return;

    if (choice.finish_reason) this.finish = choice.finish_reason;

    const delta = choice.delta;
    if (!delta) return;

    if (delta.reasoning_content) this.addThought(delta.reasoning_content);
    for (const piece of delta.reasoning_details ?? []) this.addDetail(piece);
    if (delta.thought_signature) this.signature = delta.thought_signature;
    if (delta.extra_content) this.extra = merged(this.extra, delta.extra_content);

    if (delta.content) this.content.push(delta.content);

    for (const part of delta.tool_calls ?? []) this.addCall(part);
  }

  /**
   * The charge comes split by what paid for it. Staked DIEM is spent before
   * dollars and one DIEM pays for one dollar of use, so an account that
   * stakes is charged in DIEM alone and its dollar part reads zero.
   */
  private addCost(cost: NonNullable<ChatChunk["cost"]>): void {
    const usd = amount(cost.usd);
    const diem = amount(cost.diem);
    if (usd !== null || diem !== null) this.costUsd = (usd ?? 0) + (diem ?? 0);
  }

  private addThought(fragment: string): void {
    this.thought += fragment;
    this.onThinking?.(fragment);
  }

  private addCall(part: CallDelta): void {
    const slot = this.slotOf(part);
    this.latest = slot;
    let call = this.calls.get(slot);
    if (!call) {
      call = { id: "", name: "", args: "", announced: false };
      this.calls.set(slot, call);
    }
    if (part.id) call.id = part.id;
    // Some servers send a name in pieces, others send it whole with every
    // fragment. One that repeats the name so far is the second kind.
    if (part.function?.name && part.function.name !== call.name) call.name += part.function.name;
    if (part.function?.arguments) call.args += part.function.arguments;
    if (part.thought_signature) call.signature = part.thought_signature;
    if (part.extra_content) call.extra = merged(call.extra, part.extra_content);

    if (!call.announced && call.name) {
      call.announced = true;
      this.onToolCallStart?.(call.name, slot);
    }
  }

  /**
   * Which call a fragment is part of. Its `index` says so. Some servers leave
   * the index out and send each call whole: then an id not seen before is a
   * new call, and a fragment with no id is more of the call before it. Read
   * as index 0, as they once were, two such calls ran together into one.
   */
  private slotOf(part: CallDelta): number {
    if (typeof part.index === "number") return part.index;
    if (!part.id || this.calls.size === 0) return this.latest;
    for (const [slot, call] of this.calls) if (call.id === part.id) return slot;
    return Math.max(...this.calls.keys()) + 1;
  }

  /**
   * Reasoning details come in pieces like tool calls do. Pieces of one entry
   * share an index; its text grows, anything else is stated once.
   */
  private addDetail(piece: unknown): void {
    if (typeof piece !== "object" || piece === null) return;
    const part = piece as Record<string, unknown>;
    const entry = part.index === undefined ? undefined : this.details.find((d) => d.index === part.index && d.type === part.type);
    if (!entry) {
      this.details.push({ ...part });
      return;
    }
    for (const [key, value] of Object.entries(part)) {
      const grows = ["text", "summary", "data"].includes(key) && typeof value === "string" && typeof entry[key] === "string";
      if (value !== null) entry[key] = grows ? `${entry[key] as string}${value as string}` : value;
    }
  }

  /** Did the stream say why it stopped? */
  get finished(): boolean {
    return this.finish !== null;
  }

  /** Did the model ask for tools, rather than just talking? */
  get wantsTools(): boolean {
    return this.calls.size > 0;
  }

  result(): AssistantTurn {
    // The last few letters may still be waiting to see whether they open a tag.
    this.content.end();
    const toolCalls: ToolCall[] = [...this.calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, call]) => ({
        // Some providers omit ids on single calls; synthesise a stable one
        // so the matching `tool` message can reference it.
        id: call.id || `call_${index}`,
        type: "function" as const,
        function: { name: call.name, arguments: call.args || "{}" },
        ...(call.signature ? { thought_signature: call.signature } : {}),
        ...(call.extra ? { extra_content: call.extra } : {}),
      }));

    return {
      content: this.text,
      toolCalls,
      // A stream that carried tool calls but no finish_reason still means
      // "the model wants tools" — some providers drop the field.
      finishReason: this.finish ?? (toolCalls.length > 0 ? "tool_calls" : null),
      usage: this.tokenUsage,
      costUsd: this.costUsd,
      ...(this.thought ? { reasoning: this.thought } : {}),
      ...(this.details.length > 0 ? { reasoningDetails: this.details } : {}),
      ...(this.signature ? { thoughtSignature: this.signature } : {}),
      ...(this.extra ? { extraContent: this.extra } : {}),
    };
  }
}

/** A number, or a number written as a string, which is how Venice sends balances. Null for anything else. */
export function amount(value: unknown): number | null {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

/**
 * What a provider adds of its own goes back as it came. Should it come in
 * more than one piece, a later piece adds to an earlier one, key by key.
 */
function merged(into: Record<string, unknown> | undefined, piece: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...into };
  for (const [key, value] of Object.entries(piece)) {
    const had = out[key];
    // A null in a later piece means "nothing new here", not "forget it".
    if (value === null && had !== undefined) continue;
    out[key] = isRecord(value) && isRecord(had) ? merged(had, value) : value;
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Consume a whole SSE body into one turn. */
export async function collectStream(
  body: ReadableStream<Uint8Array>,
  onText?: (fragment: string) => void,
  onToolCallStart?: (name: string, index: number) => void,
  onThinking?: (fragment: string) => void,
): Promise<AssistantTurn> {
  const acc = new StreamAccumulator(onText, onToolCallStart, onThinking);
  const events = parseSSE(body);
  let step = await events.next();
  while (!step.done) {
    acc.push(step.value);
    step = await events.next();
  }
  const sawDone = step.value;
  // Neither [DONE] nor a finish_reason: the connection dropped mid-answer.
  // Returning what arrived would hand the agent half a sentence as a final reply.
  if (!sawDone && !acc.finished) {
    throw new VeniceStreamError("The stream ended before the model finished (no finish_reason, no [DONE]).");
  }
  return acc.result();
}

import type { AssistantTurn, ChatChunk, ToolCall, Usage } from "./types.js";
import { VeniceStreamError } from "./errors.js";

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

interface PartialCall {
  id: string;
  name: string;
  args: string;
  announced: boolean;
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
  private finish: string | null = null;
  private tokenUsage: Usage | null = null;
  private costUsd: number | null = null;
  private thought = "";
  private details: Record<string, unknown>[] = [];

  constructor(
    private readonly onText?: (fragment: string) => void,
    private readonly onToolCallStart?: (name: string, index: number) => void,
    private readonly onThinking?: (fragment: string) => void,
  ) {}

  push(chunk: ChatChunk): void {
    // An error sent inside a 200 stream is still an error. Treating it as an
    // empty turn would end the task as if the model had nothing more to say.
    if (chunk.error) {
      const message = typeof chunk.error === "string" ? chunk.error : chunk.error.message ?? JSON.stringify(chunk.error);
      throw new VeniceStreamError(`Venice reported an error mid-stream: ${message}`);
    }
    if (chunk.usage) this.tokenUsage = chunk.usage;
    const cost = Number(chunk.cost?.usd ?? NaN);
    if (Number.isFinite(cost)) this.costUsd = cost;

    const choice = chunk.choices?.[0];
    if (!choice) return;

    if (choice.finish_reason) this.finish = choice.finish_reason;

    const delta = choice.delta;
    if (!delta) return;

    if (delta.reasoning_content) {
      this.thought += delta.reasoning_content;
      this.onThinking?.(delta.reasoning_content);
    }
    for (const piece of delta.reasoning_details ?? []) this.addDetail(piece);

    if (delta.content) {
      this.text += delta.content;
      this.onText?.(delta.content);
    }

    for (const part of delta.tool_calls ?? []) {
      const index = part.index ?? 0;
      let call = this.calls.get(index);
      if (!call) {
        call = { id: "", name: "", args: "", announced: false };
        this.calls.set(index, call);
      }
      if (part.id) call.id = part.id;
      if (part.function?.name) call.name += part.function.name;
      if (part.function?.arguments) call.args += part.function.arguments;

      if (!call.announced && call.name) {
        call.announced = true;
        this.onToolCallStart?.(call.name, index);
      }
    }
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
    const toolCalls: ToolCall[] = [...this.calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, call]) => ({
        // Some providers omit ids on single calls; synthesise a stable one
        // so the matching `tool` message can reference it.
        id: call.id || `call_${index}`,
        type: "function" as const,
        function: { name: call.name, arguments: call.args || "{}" },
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
    };
  }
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

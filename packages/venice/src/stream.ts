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
): AsyncGenerator<ChatChunk> {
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
        if (chunk === "done") return;
        if (chunk) yield chunk;
      }
    }
    // Flush whatever is left (servers that omit the final blank line).
    const tail = parseEvent(buffer);
    if (tail && tail !== "done") yield tail;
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

  constructor(
    private readonly onText?: (fragment: string) => void,
    private readonly onToolCallStart?: (name: string, index: number) => void,
  ) {}

  push(chunk: ChatChunk): void {
    if (chunk.usage) this.tokenUsage = chunk.usage;

    const choice = chunk.choices?.[0];
    if (!choice) return;

    if (choice.finish_reason) this.finish = choice.finish_reason;

    const delta = choice.delta;
    if (!delta) return;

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
    };
  }
}

/** Consume a whole SSE body into one turn. */
export async function collectStream(
  body: ReadableStream<Uint8Array>,
  onText?: (fragment: string) => void,
  onToolCallStart?: (name: string, index: number) => void,
): Promise<AssistantTurn> {
  const acc = new StreamAccumulator(onText, onToolCallStart);
  for await (const chunk of parseSSE(body)) acc.push(chunk);
  return acc.result();
}

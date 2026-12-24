import type { RetryNotice } from "./retry.js";

/** Venice is OpenAI-compatible; these are the wire shapes we rely on. */

export type Role = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface Message {
  role: Role;
  content?: string | null;
  /** assistant only */
  tool_calls?: ToolCall[];
  /** tool only — which call this answers */
  tool_call_id?: string;
  name?: string;
  /**
   * assistant only: what a reasoning model thought before answering. Such a
   * model may need it back while its tool calls are being answered.
   */
  reasoning_content?: string;
  reasoning_details?: unknown[];
  /** user only: pictures that go with the text. */
  images?: ImagePart[];
}

export interface ImagePart {
  /** For showing which file it was. */
  name: string;
  mediaType: string;
  /** Base64, without the `data:` prefix. */
  data: string;
}

export interface ToolDef {
  type: "function";
  function: {
    name: string;
    description: string;
    /** JSON Schema */
    parameters: Record<string, unknown>;
  };
}

/**
 * Venice privacy ladder, weakest to strongest.
 * The ordering is load-bearing: `resolveTier` refuses to go down it.
 */
export const TIERS = ["open", "private", "tee", "sealed"] as const;
export type PrivacyTier = (typeof TIERS)[number];

export interface ModelInfo {
  id: string;
  contextLength: number | null;
  /** Baseline tier the model runs at with no extra flags. */
  privacy: PrivacyTier;
  supportsE2EE: boolean;
  supportsTeeAttestation: boolean;
  supportsFunctionCalling: boolean;
  traits: string[];
  /** Venice marks the model as tuned for code. */
  optimizedForCode?: boolean;
  /** Levels of thinking the model can be set to, lightest first. Empty when it takes none. */
  efforts?: string[];
  /** Pictures allowed in one request; 0 for a model that cannot see. */
  maxImages?: number;
  price?: ModelPrice | null;
  /** Listed, but not answering right now. */
  offline?: boolean;
  /** Has a removal date, so not one to start new work on. */
  retiring?: boolean;
}

/** US dollars per million tokens. */
export interface PriceRow {
  input: number;
  output: number;
  cacheRead: number | null;
  cacheWrite: number | null;
}

export interface ModelPrice extends PriceRow {
  /** Dearer rates for the whole request once the prompt is longer than `above`. */
  long: (PriceRow & { above: number }) | null;
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_creation_input_tokens?: number; cache_write_tokens?: number };
}

/** What one assistant turn produced, after the stream is fully consumed. */
export interface AssistantTurn {
  content: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  usage: Usage | null;
  reasoning?: string;
  reasoningDetails?: unknown[];
  /** What Venice says the request cost, in US dollars. */
  costUsd?: number | null;
  /** The account's balance before this request, when Venice sent it. */
  balanceUsd?: number | null;
}

/** One hit of a web search. */
export interface SearchResult {
  title: string;
  url: string;
  /** A few lines of the page. */
  content: string;
  /** When the page is from, where the search engine says. */
  date: string | null;
}

/** Raw streaming chunk, as it comes off the wire. */
export interface ChatChunk {
  id?: string;
  model?: string;
  usage?: Usage | null;
  cost?: { usd?: number | string } | null;
  /** Some servers report failures inside a 200 stream instead of as a status. */
  error?: { message?: string; code?: string | number } | string;
  choices?: Array<{
    index?: number;
    finish_reason?: string | null;
    delta?: {
      role?: Role;
      content?: string | null;
      reasoning_content?: string | null;
      reasoning_details?: unknown[] | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: "function";
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
}

export interface ChatRequest {
  model: string;
  messages: Message[];
  tools?: ToolDef[];
  temperature?: number;
  maxTokens?: number;
  /** How hard a reasoning model should think; one of its `efforts`. */
  effort?: string;
  /** The same for every request of one conversation, so that Venice can reuse what it has already read. */
  cacheKey?: string;
  /** Abort mid-stream (Ctrl-C). */
  signal?: AbortSignal;
  /** Called for every text fragment as it arrives. */
  onText?: (fragment: string) => void;
  /** Called for every piece of a reasoning model's thinking. */
  onThinking?: (fragment: string) => void;
  /** Called the first time each tool call is named, before its arguments finish. */
  onToolCallStart?: (name: string, index: number) => void;
  /** Called before waiting to try again. Text streamed so far will be sent anew. */
  onRetry?: (notice: RetryNotice) => void;
}

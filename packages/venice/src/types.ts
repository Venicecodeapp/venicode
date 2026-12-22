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
  /** Listed, but not answering right now. */
  offline?: boolean;
  /** Has a removal date, so not one to start new work on. */
  retiring?: boolean;
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

/** What one assistant turn produced, after the stream is fully consumed. */
export interface AssistantTurn {
  content: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  usage: Usage | null;
}

/** Raw streaming chunk, as it comes off the wire. */
export interface ChatChunk {
  id?: string;
  model?: string;
  usage?: Usage | null;
  /** Some servers report failures inside a 200 stream instead of as a status. */
  error?: { message?: string; code?: string | number } | string;
  choices?: Array<{
    index?: number;
    finish_reason?: string | null;
    delta?: {
      role?: Role;
      content?: string | null;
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
  /** Abort mid-stream (Ctrl-C). */
  signal?: AbortSignal;
  /** Called for every text fragment as it arrives. */
  onText?: (fragment: string) => void;
  /** Called the first time each tool call is named, before its arguments finish. */
  onToolCallStart?: (name: string, index: number) => void;
}

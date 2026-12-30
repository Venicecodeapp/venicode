import type { Usage } from "@venicode/venice";

/** The tokens a session has used, as Venice counted them. */
export interface TokensUsed {
  requests: number;
  /** Everything that was sent, `cached` included. */
  input: number;
  /** The part of `input` that Venice had already read, which is cheaper. */
  cached: number;
  /** Everything the model wrote, `thinking` included. */
  output: number;
  /** The part of `output` that was reasoning. Not every model says. */
  thinking: number;
}

export const NOTHING_USED: Readonly<TokensUsed> = { requests: 0, input: 0, cached: 0, output: 0, thinking: 0 };

export function countUse(used: TokensUsed, usage: Usage): void {
  used.requests++;
  used.input += usage.prompt_tokens;
  used.cached += Math.min(usage.prompt_tokens_details?.cached_tokens ?? 0, usage.prompt_tokens);
  used.output += usage.completion_tokens;
  used.thinking += Math.min(usage.completion_tokens_details?.reasoning_tokens ?? 0, usage.completion_tokens);
}

/** Read back from a session's description, which may have come with a project: numbers, or nothing. */
export function asTokensUsed(value: unknown): TokensUsed | null {
  if (typeof value !== "object" || value === null) return null;
  const used = { ...NOTHING_USED };
  for (const key of Object.keys(used) as (keyof TokensUsed)[]) {
    const n = (value as Record<string, unknown>)[key];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return null;
    used[key] = n;
  }
  return used;
}

/** In words, one line for each side. Empty when nothing was counted. */
export function describeUse(used: TokensUsed): string[] {
  if (used.requests === 0) return [];
  const n = (tokens: number): string => tokens.toLocaleString("en-US");
  const share = Math.round((used.cached / Math.max(1, used.input)) * 100);
  return [
    `Sent: ${n(used.input)} tokens in ${n(used.requests)} request${used.requests === 1 ? "" : "s"}` +
      (used.cached > 0 ? `, ${n(used.cached)} of them (${share}%) from Venice's cache` : ""),
    `Written by the model: ${n(used.output)} tokens` + (used.thinking > 0 ? `, ${n(used.thinking)} of them thinking` : ""),
  ];
}

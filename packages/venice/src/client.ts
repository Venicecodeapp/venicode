import type { AssistantTurn, ChatRequest, Message, ModelInfo, PrivacyTier, SearchResult } from "./types.js";
import { VeniceHttpError } from "./errors.js";
import { collectStream } from "./stream.js";
import { withRetry, type RetryOptions } from "./retry.js";
import { parseModels, priceOf } from "./models.js";
import { assertTierSupported, isTier, SEALED_AVAILABLE } from "./privacy.js";
import { PrivacyUnavailableError } from "./errors.js";

export const VENICE_BASE_URL = "https://api.venice.ai/api/v1";

export interface VeniceClientOptions {
  apiKey: string;
  baseUrl?: string;
  /** Injected for tests: lets the whole loop run off recorded fixtures. */
  fetchImpl?: typeof fetch;
  /** Privacy tier every request must meet. Requests fail rather than downgrade. */
  tier?: PrivacyTier;
  /** For tests: how to wait between attempts, and how many to make. */
  retry?: Pick<RetryOptions, "retries" | "sleep" | "random">;
}

export class VeniceClient {
  private readonly baseUrl: string;
  private readonly doFetch: typeof fetch;
  private modelCache: Map<string, ModelInfo> | null = null;
  readonly tier: PrivacyTier;

  constructor(private readonly opts: VeniceClientOptions) {
    this.baseUrl = (opts.baseUrl ?? VENICE_BASE_URL).replace(/\/+$/, "");
    this.doFetch = opts.fetchImpl ?? globalThis.fetch;
    const tier = opts.tier ?? "private";
    if (!isTier(tier)) {
      throw new PrivacyUnavailableError(String(tier), "-", "unknown tier");
    }
    this.tier = tier;
  }

  private headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      // The catalogue is open to anyone, so it can be read before there is a key.
      ...(this.opts.apiKey ? { authorization: `Bearer ${this.opts.apiKey}` } : {}),
      // Deliberately generic: no project name, no machine id, nothing
      // that identifies this user or their work.
      "user-agent": "venicode",
    };
  }

  /**
   * Ask Venice whether the key works. The model list answers anyone, so it
   * proves nothing about a key.
   */
  async checkKey(): Promise<{ balanceUsd: number | null }> {
    const json = await withRetry(async () => {
      const res = await this.doFetch(`${this.baseUrl}/api_keys/rate_limits`, { headers: this.headers() });
      if (!res.ok) throw await VeniceHttpError.from(res);
      return (await res.json()) as { data?: { balances?: { USD?: unknown } } } | null;
    }, this.opts.retry);
    return { balanceUsd: amount(json?.data?.balances?.USD) };
  }

  /** Model catalogue with privacy capabilities, cached for the process. */
  async models(): Promise<Map<string, ModelInfo>> {
    if (this.modelCache) return this.modelCache;
    const json = await withRetry(async () => {
      const res = await this.doFetch(`${this.baseUrl}/models?type=text`, { headers: this.headers() });
      if (!res.ok) throw await VeniceHttpError.from(res);
      return (await res.json()) as unknown;
    }, this.opts.retry);
    this.modelCache = parseModels(json);
    return this.modelCache;
  }

  /**
   * Check a model can actually honour this client's tier.
   * Call once at boot — not per request — then trust it.
   */
  async verifyTier(modelId: string): Promise<ModelInfo> {
    const models = await this.models();
    const info = models.get(modelId);
    if (!info) {
      throw new VeniceHttpError(404, `Unknown model "${modelId}"`);
    }
    assertTierSupported(this.tier, info);
    return info;
  }

  /**
   * Search the web through Venice, which passes the query to Brave Search.
   * A search engine cannot answer what it cannot read, so the query travels
   * as plain text at every tier; the caller asks the user first.
   */
  async search(query: string, opts: { limit?: number; signal?: AbortSignal } = {}): Promise<SearchResult[]> {
    if (this.tier === "sealed" && !SEALED_AVAILABLE) {
      throw new PrivacyUnavailableError("sealed", "search", "end-to-end encryption is not built into venicode yet");
    }
    const payload = JSON.stringify({ query, limit: opts.limit ?? 8, search_provider: "brave" });
    const json = await withRetry(async () => {
      const res = await this.doFetch(`${this.baseUrl}/augment/search`, {
        method: "POST",
        headers: this.headers(),
        body: payload,
        signal: opts.signal ?? null,
      });
      if (!res.ok) throw await VeniceHttpError.from(res);
      return (await res.json()) as unknown;
    }, { ...this.opts.retry, signal: opts.signal });
    return parseResults(json);
  }

  async chat(req: ChatRequest): Promise<AssistantTurn> {
    // Second lock behind verifyTier: a caller that skipped verification must
    // still not get a plaintext request out of a "sealed" client.
    if (this.tier === "sealed" && !SEALED_AVAILABLE) {
      throw new PrivacyUnavailableError("sealed", req.model, "end-to-end encryption is not built into venicode yet");
    }
    const body: Record<string, unknown> = {
      model: req.model,
      messages: req.messages.map(toWire),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.tools?.length) {
      body.tools = req.tools;
      body.tool_choice = "auto";
    }
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    if (req.effort !== undefined) body.reasoning_effort = req.effort;
    if (req.cacheKey !== undefined) body.prompt_cache_key = req.cacheKey;

    body.venice_parameters = {
      // Privacy-positive default: never let the provider run a web search
      // against the user's prompt unless it is explicitly asked for.
      enable_web_search: "off",
      // Venice otherwise adds instructions of its own, written for its chat
      // app, next to ours. The model should get one set, and one we can read.
      include_venice_system_prompt: false,
    };

    const payload = JSON.stringify(body);
    // The whole turn is one attempt: half an answer cannot be continued, so a
    // stream that drops starts again. Nothing has been acted on by then; tools
    // run only once a turn is complete.
    return withRetry(async () => {
      const res = await this.doFetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: this.headers(),
        body: payload,
        signal: req.signal ?? null,
      });
      if (!res.ok) throw await VeniceHttpError.from(res);
      if (!res.body) throw new VeniceHttpError(res.status, "empty response body");
      const turn = await collectStream(res.body, req.onText, req.onToolCallStart, req.onThinking);
      const price = this.modelCache?.get(req.model)?.price;
      return {
        ...turn,
        costUsd: turn.costUsd ?? (turn.usage && price ? priceOf(turn.usage, price) : null),
        balanceUsd: amount(res.headers.get("x-venice-balance-usd")),
      };
    }, { ...this.opts.retry, signal: req.signal, onRetry: req.onRetry });
  }
}

/** What a search answer holds, whatever else is in it. */
function parseResults(json: unknown): SearchResult[] {
  const results = (json as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return [];
  return results.flatMap((entry: Record<string, unknown> | null) => {
    if (typeof entry?.url !== "string" || !/^https?:\/\//i.test(entry.url)) return [];
    return [{
      url: entry.url,
      title: typeof entry.title === "string" ? entry.title : "",
      content: typeof entry.content === "string" ? entry.content : "",
      date: typeof entry.date === "string" && entry.date !== "" ? entry.date : null,
    }];
  });
}

/** A message as the API takes it: pictures become parts of the content. */
function toWire(message: Message): Record<string, unknown> {
  const { images, ...rest } = message;
  if (!images?.length) return rest;
  return {
    ...rest,
    content: [
      ...(message.content ? [{ type: "text", text: message.content }] : []),
      ...images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.mediaType};base64,${i.data}` } })),
    ],
  };
}

function amount(value: unknown): number | null {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

import type { AssistantTurn, ChatRequest, Message, ModelInfo, ModelPrice, PrivacyTier, SearchResult } from "./types.js";
import { DROPPED } from "./types.js";
import { VeniceHttpError } from "./errors.js";
import { amount, collectStream } from "./stream.js";
import { whyRetry, withRetry, type RetryOptions } from "./retry.js";
import { affordableAnswer, defaultEffort, parseModels, priceOf } from "./models.js";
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

/**
 * What a key that works has to spend. Venice spends DIEM first, then the
 * credit of a plan, then dollars. A figure it did not give is left out.
 */
export interface KeyCheck {
  /** US dollar credit; null when Venice did not say. */
  balanceUsd: number | null;
  /** Staked DIEM left of today's allowance. One DIEM pays for one dollar of use. */
  balanceDiem?: number;
  /** Credit that came with a paid plan, in US dollars. Zero on a plan without any. */
  balanceBundledUsd?: number;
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
  async checkKey(): Promise<KeyCheck> {
    const json = await withRetry(async () => {
      const res = await this.doFetch(`${this.baseUrl}/api_keys/rate_limits`, { headers: this.headers() });
      if (!res.ok) throw await VeniceHttpError.from(res);
      return (await res.json()) as { data?: { balances?: { USD?: unknown; DIEM?: unknown; BUNDLED_CREDITS?: unknown } } } | null;
    }, this.opts.retry);
    const balances = json?.data?.balances;
    const diem = amount(balances?.DIEM);
    const bundled = amount(balances?.BUNDLED_CREDITS);
    return {
      balanceUsd: amount(balances?.USD),
      ...(diem !== null ? { balanceDiem: diem } : {}),
      ...(bundled !== null ? { balanceBundledUsd: bundled } : {}),
    };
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
      return jsonOf(res);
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
    const effort = req.effort ?? defaultEffort(this.modelCache?.get(req.model)?.efforts);
    if (effort !== undefined) body.reasoning_effort = effort;
    if (req.cacheKey !== undefined) body.prompt_cache_key = req.cacheKey;

    body.venice_parameters = {
      // Privacy-positive default: never let the provider run a web search
      // against the user's prompt unless it is explicitly asked for.
      enable_web_search: "off",
      // Venice otherwise adds instructions of its own, written for its chat
      // app, next to ours. The model should get one set, and one we can read.
      include_venice_system_prompt: false,
    };

    const affordable = req.maxCostUsd === undefined
      ? null
      : affordableAnswer(this.modelCache?.get(req.model), Math.ceil(textLength(body) / 4), req.maxCostUsd);
    const most = Math.min(req.maxTokens ?? Infinity, affordable ?? Infinity);
    if (most !== Infinity) body.max_completion_tokens = most;

    const payload = JSON.stringify(body);
    // The whole turn is one attempt: a stream that drops starts again, unless
    // enough of it came for the caller to go on from. Nothing has been acted
    // on by then; tools run only once a turn is complete.
    return withRetry(async () => {
      const res = await this.doFetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: this.headers(),
        body: payload,
        signal: req.signal ?? null,
      });
      if (!res.ok) throw await VeniceHttpError.from(res);
      let shown = "";
      const onText = (fragment: string): void => {
        shown += fragment;
        req.onText?.(fragment);
      };
      const turn = await collectStream(await eventStream(res), onText, req.onToolCallStart, req.onThinking).catch((err: unknown): AssistantTurn => {
        const enough = req.keepFrom !== undefined && shown.trim().length >= req.keepFrom;
        if (!enough || req.signal?.aborted || whyRetry(err) === null) throw err;
        return { content: shown, toolCalls: [], finishReason: DROPPED, usage: null };
      });
      const diem = amount(res.headers.get("x-venice-balance-diem"));
      return {
        ...turn,
        ...(most === affordable && turn.finishReason === "length" ? { outOfMoney: true } : {}),
        costUsd: costOf(turn, this.modelCache?.get(req.model)?.price),
        balanceUsd: amount(res.headers.get("x-venice-balance-usd")),
        ...(diem !== null ? { balanceDiem: diem } : {}),
      };
    }, { ...this.opts.retry, signal: req.signal, onRetry: req.onRetry });
  }
}

/** Characters in a request, without its pictures: they are counted by size, not by their encoding. */
function textLength(body: unknown): number {
  return JSON.stringify(body, (_key, value: unknown) => (typeof value === "string" && value.startsWith("data:") ? "" : value)).length;
}

/** What a search answer holds, whatever else is in it. */
/**
 * The JSON of a 200. A sign-in page that answered in Venice's place is a 200
 * too, and is reported as what it is rather than as JSON that will not parse.
 */
async function jsonOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new VeniceHttpError(res.status, text);
  }
}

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

/**
 * The body of a 200, once it is known to hold the stream that was asked for.
 *
 * The sign-in page of a hotel's network arrives with a 200 too, and so does a
 * proxy's own JSON. Read as a stream these hold no events, which looked like
 * an answer that was cut off and was asked for four more times.
 */
async function eventStream(res: Response): Promise<ReadableStream<Uint8Array>> {
  if (!res.body) throw new VeniceHttpError(res.status, "empty response body");
  const type = res.headers.get("content-type");
  if (type === null || /^\s*text\/event-stream/i.test(type)) return res.body;
  // Called something else. Events under the wrong name are still events, and
  // a body of them opens with a field or a comment, never with "<" or "{".
  const text = await res.text();
  if (/^\s*(data|event|id|retry)?:/.test(text)) return new Response(text).body!;
  throw new VeniceHttpError(res.status, text);
}

/**
 * What the turn cost: Venice's figure, and the catalogue's price when it gave
 * none. A charge of nothing for a request that used tokens is not taken over
 * a price that is known, so that a session does not read as free when it was
 * only not counted.
 */
function costOf(turn: AssistantTurn, price: ModelPrice | null | undefined): number | null {
  const listed = turn.usage && price ? priceOf(turn.usage, price) : null;
  const said = turn.costUsd ?? null;
  const used = (turn.usage?.prompt_tokens ?? 0) + (turn.usage?.completion_tokens ?? 0) > 0;
  return said === null || (said === 0 && used && listed !== null) ? listed : said;
}

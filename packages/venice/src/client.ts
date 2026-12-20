import type { AssistantTurn, ChatRequest, ModelInfo, PrivacyTier } from "./types.js";
import { VeniceHttpError } from "./errors.js";
import { collectStream } from "./stream.js";
import { parseModels } from "./models.js";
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
      authorization: `Bearer ${this.opts.apiKey}`,
      // Deliberately generic: no project name, no machine id, nothing
      // that identifies this user or their work.
      "user-agent": "veniceapp",
    };
  }

  /** Model catalogue with privacy capabilities, cached for the process. */
  async models(): Promise<Map<string, ModelInfo>> {
    if (this.modelCache) return this.modelCache;
    const res = await this.doFetch(`${this.baseUrl}/models?type=text`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new VeniceHttpError(res.status, await res.text());
    const json = (await res.json()) as unknown;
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

  async chat(req: ChatRequest): Promise<AssistantTurn> {
    // Second lock behind verifyTier: a caller that skipped verification must
    // still not get a plaintext request out of a "sealed" client.
    if (this.tier === "sealed" && !SEALED_AVAILABLE) {
      throw new PrivacyUnavailableError("sealed", req.model, "end-to-end encryption is not built into veniceapp yet");
    }
    const body: Record<string, unknown> = {
      model: req.model,
      messages: req.messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.tools?.length) {
      body.tools = req.tools;
      body.tool_choice = "auto";
    }
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;

    // Privacy-positive default: never let the provider run a web search
    // against the user's prompt unless it is explicitly asked for.
    body.venice_parameters = { enable_web_search: "off" };

    const res = await this.doFetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: req.signal ?? null,
    });

    if (!res.ok) throw new VeniceHttpError(res.status, await res.text());
    if (!res.body) throw new VeniceHttpError(res.status, "empty response body");

    return collectStream(res.body, req.onText, req.onToolCallStart);
  }
}

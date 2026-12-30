import type { ModelInfo, ModelPrice, PriceRow, PrivacyTier, Usage } from "./types.js";
import { TIERS } from "./types.js";
import { meetsTier } from "./privacy.js";

/**
 * Venice reports capabilities under `model_spec`. The exact field names are
 * read defensively: the catalogue changes often and a renamed flag must
 * degrade to "unsupported" rather than crash or, worse, silently claim
 * a privacy guarantee we cannot deliver.
 */
export function parseModels(payload: unknown): Map<string, ModelInfo> {
  const out = new Map<string, ModelInfo>();
  const rows = (payload as { data?: unknown[] } | null)?.data;
  if (!Array.isArray(rows)) return out;

  for (const row of rows) {
    const r = row as Record<string, any>;
    const id = typeof r?.id === "string" ? r.id : null;
    if (!id) continue;

    const spec = (r.model_spec ?? {}) as Record<string, any>;
    const caps = (spec.capabilities ?? {}) as Record<string, any>;

    out.set(id, {
      id,
      contextLength:
        num(spec.availableContextTokens) ?? num(caps.availableContextTokens) ?? null,
      privacy: asTier(spec.privacy),
      supportsE2EE: caps.supportsE2EE === true,
      supportsTeeAttestation: caps.supportsTeeAttestation === true,
      // Absent flag is treated as "yes" only because every current text model
      // supports it; the agent surfaces a clear error if a call is refused.
      supportsFunctionCalling: caps.supportsFunctionCalling !== false,
      traits: strings(spec.traits),
      optimizedForCode: caps.optimizedForCode === true,
      efforts: caps.supportsReasoningEffort === true ? strings(caps.reasoningEffortOptions) : [],
      maxOutput: num(spec.maxCompletionTokens),
      // One, unless the catalogue says it takes more.
      maxImages: caps.supportsVision === true ? (num(caps.maxImages) ?? 1) : 0,
      price: asPrice(spec.pricing),
      offline: spec.offline === true,
      retiring: spec.deprecation != null,
    });
  }
  return out;
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((item): item is string => typeof item === "string") : [];
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Null unless both prices are there: half a price would show as a bargain. */
function asRow(v: unknown): PriceRow | null {
  const row = (v ?? {}) as Record<string, { usd?: unknown } | undefined>;
  const input = num(row.input?.usd);
  const output = num(row.output?.usd);
  if (input === null || output === null) return null;
  return { input, output, cacheRead: num(row.cache_input?.usd), cacheWrite: num(row.cache_write?.usd) };
}

function asPrice(v: unknown): ModelPrice | null {
  const base = asRow(v);
  if (!base) return null;
  const extended = (v as { extended?: { context_token_threshold?: unknown } }).extended;
  const above = num(extended?.context_token_threshold);
  const row = asRow(extended);
  return { ...base, long: row && above !== null ? { ...row, above } : null };
}

/** What a request costs at the catalogue's prices, for when Venice does not say. */
export function priceOf(usage: Usage, price: ModelPrice): number {
  const row = price.long && usage.prompt_tokens > price.long.above ? price.long : price;
  const details = usage.prompt_tokens_details ?? {};
  const read = Math.min(details.cached_tokens ?? 0, usage.prompt_tokens);
  const written = Math.min(details.cache_creation_input_tokens ?? details.cache_write_tokens ?? 0, usage.prompt_tokens - read);
  return (
    ((usage.prompt_tokens - read - written) * row.input +
      read * (row.cacheRead ?? row.input) +
      written * (row.cacheWrite ?? row.input) +
      usage.completion_tokens * row.output) /
    1_000_000
  );
}

/** Below this an answer says nothing at all, so a request that is sent is given at least this much. */
const LEAST_ANSWER = 256;

/**
 * How many tokens of answer `usd` pays for after a prompt of about
 * `promptTokens`. Null when the model would stop before that anyway, or when
 * the catalogue does not say enough to tell: a limit above what the model
 * takes gets the whole request refused.
 */
export function affordableAnswer(model: ModelInfo | undefined, promptTokens: number, usd: number): number | null {
  if (!model?.price || !model.maxOutput) return null;
  const { price } = model;
  const row = price.long && promptTokens > price.long.above ? price.long : price;
  if (row.output <= 0) return null;
  // Most of a long prompt comes from the cache, but not always, so it is
  // counted in full: the answer may end a little early, never far too late.
  const tokens = Math.max(LEAST_ANSWER, Math.floor((usd * 1_000_000 - promptTokens * row.input) / row.output));
  const room = model.contextLength === null ? Infinity : model.contextLength - promptTokens;
  return tokens < Math.min(model.maxOutput, room) ? tokens : null;
}

function asTier(v: unknown): PrivacyTier {
  return typeof v === "string" && (TIERS as readonly string[]).includes(v)
    ? (v as PrivacyTier)
    : "open";
}

/**
 * Pick the uncensored model by trait, never by hardcoded id.
 * Venice version-bumps these ids (`-1-2` -> `-1-3`) and a pinned id
 * silently becomes a 404 on upgrade.
 */
export function pickUncensored(models: Map<string, ModelInfo>): ModelInfo | null {
  for (const m of models.values()) if (m.traits.includes("most_uncensored")) return m;
  return null;
}

/**
 * The model used when the user named none.
 *
 * It has to meet the tier: the first model in the catalogue is as likely as
 * not one that venicode would then refuse to talk to. Among those that do,
 * Venice's own pick for code comes first, then models tuned for code.
 */
export function pickCodingModel(
  models: Map<string, ModelInfo>,
  tier: PrivacyTier,
  needs: { images?: number } = {},
): ModelInfo | null {
  const usable = [...models.values()].filter(
    (m) => m.supportsFunctionCalling && !m.offline && meetsTier(tier, m) && (m.maxImages ?? 0) >= (needs.images ?? 0),
  );
  const lasting = usable.filter((m) => !m.retiring);
  const from = lasting.length > 0 ? lasting : usable;
  return (
    from.find((m) => m.traits.includes("default_code")) ??
    from.find((m) => m.optimizedForCode) ??
    from[0] ??
    null
  );
}

/**
 * The models worth coding with: those that take tools, that Venice marks as
 * good for code, and that are not about to go. Its own pick for code first,
 * then the dearest, which is as close to "strongest" as the catalogue gets.
 */
export function codingModels(models: Map<string, ModelInfo>): ModelInfo[] {
  const rank = (m: ModelInfo): number => (m.traits.includes("default_code") ? Infinity : (m.price?.output ?? 0));
  return [...models.values()]
    .filter((m) => m.supportsFunctionCalling && m.optimizedForCode && !m.offline && !m.retiring)
    .sort((a, b) => (rank(a) === rank(b) ? a.id.localeCompare(b.id) : rank(b) - rank(a)));
}

/** Why this level of thinking cannot be used with this model; null when it can. */
export function effortProblem(model: ModelInfo | undefined, effort: string): string | null {
  const efforts = model?.efforts ?? [];
  if (efforts.includes(effort)) return null;
  const name = model?.id ?? "This model";
  return efforts.length > 0
    ? `${name} does not know the effort "${effort}". It takes: ${efforts.join(", ")}.`
    : `${name} has no effort setting.`;
}

/**
 * How hard a model thinks when nobody chose. Left alone, some models run at
 * their top level, where one request can cost several times as much for the
 * same work. Undefined for a model without this level: it keeps its own.
 */
export function defaultEffort(efforts: string[] | undefined): string | undefined {
  return efforts?.includes("high") ? "high" : undefined;
}

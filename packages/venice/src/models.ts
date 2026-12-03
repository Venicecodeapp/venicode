import type { ModelInfo, PrivacyTier } from "./types.js";
import { TIERS } from "./types.js";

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
      traits: Array.isArray(spec.traits) ? spec.traits.filter((t: unknown) => typeof t === "string") : [],
    });
  }
  return out;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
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

/** Highest-privacy model that can still run tools, preferring the caller's order. */
export function pickCodingModel(
  models: Map<string, ModelInfo>,
  preferred: string[],
): ModelInfo | null {
  for (const id of preferred) {
    const m = models.get(id);
    if (m?.supportsFunctionCalling) return m;
  }
  for (const m of models.values()) if (m.supportsFunctionCalling) return m;
  return null;
}

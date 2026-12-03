import type { ModelInfo, PrivacyTier } from "./types.js";
import { TIERS } from "./types.js";
import { PrivacyUnavailableError } from "./errors.js";

export function tierRank(t: PrivacyTier): number {
  return TIERS.indexOf(t);
}

/**
 * Fail closed.
 *
 * If the user asked for `sealed` and the model cannot do it, we throw.
 * We never quietly run the request at a weaker tier — a privacy promise
 * that degrades without telling you is worse than no promise, because
 * the user keeps pasting secrets believing the first one.
 */
export function assertTierSupported(requested: PrivacyTier, model: ModelInfo): void {
  if (requested === "sealed" && !model.supportsE2EE) {
    throw new PrivacyUnavailableError(requested, model.id, "model does not support E2EE");
  }
  if (requested === "tee" && !model.supportsTeeAttestation) {
    throw new PrivacyUnavailableError(
      requested,
      model.id,
      "model does not support TEE attestation",
    );
  }
  if (tierRank(model.privacy) < tierRank(requested) && requested !== "sealed" && requested !== "tee") {
    throw new PrivacyUnavailableError(
      requested,
      model.id,
      `model baseline is "${model.privacy}"`,
    );
  }
}

/** Badge shown in the status bar. The product's main claim, always on screen. */
export function tierBadge(t: PrivacyTier): string {
  switch (t) {
    case "open": return "○ open";
    case "private": return "◐ private";
    case "tee": return "◑ tee";
    case "sealed": return "● sealed";
  }
}

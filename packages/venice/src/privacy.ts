import type { ModelInfo, PrivacyTier } from "./types.js";
import { TIERS } from "./types.js";
import { PrivacyUnavailableError } from "./errors.js";

export function tierRank(t: PrivacyTier): number {
  return TIERS.indexOf(t);
}

export function isTier(value: unknown): value is PrivacyTier {
  return typeof value === "string" && (TIERS as readonly string[]).includes(value);
}

/**
 * Read a tier the user typed. Case and surrounding space are forgiven;
 * anything else is refused. An unknown tier must never reach the checks
 * below: `tierRank` of a typo is -1, which every comparison lets through.
 */
export function parseTier(input: string): PrivacyTier {
  const tier = input.trim().toLowerCase();
  if (!isTier(tier)) {
    throw new PrivacyUnavailableError(input, "-", `unknown tier; use one of ${TIERS.join(", ")}`);
  }
  return tier;
}

/**
 * Whether venicode itself can deliver this tier today. `sealed` means the prompt
 * is encrypted on this machine to an attested enclave; until that transport
 * exists, asking for it must stop the request, not send it in plaintext under
 * a "sealed" badge.
 */
export const SEALED_AVAILABLE = false;
const SEALED_MISSING = "end-to-end encryption is not built into venicode yet, so nothing is sent. Use the tee or private tier";

/** Why no model could be picked, in words that say what to change. */
export function noModelMessage(tier: PrivacyTier, images = 0): string {
  if (tier === "sealed" && !SEALED_AVAILABLE) return new PrivacyUnavailableError(tier, "-", SEALED_MISSING).message;
  return `Venice lists no model at "${tier}" that can call tools${images > 0 ? " and look at your pictures" : ""}.`;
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
  if (!isTier(requested)) {
    throw new PrivacyUnavailableError(String(requested), model.id, `unknown tier; use one of ${TIERS.join(", ")}`);
  }
  if (requested === "sealed" && !SEALED_AVAILABLE) {
    throw new PrivacyUnavailableError(requested, model.id, SEALED_MISSING);
  }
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

/** Whether a request to this model can be made at this tier. */
export function meetsTier(requested: PrivacyTier, model: ModelInfo): boolean {
  try {
    assertTierSupported(requested, model);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether continuing a session at `requested` would send its transcript at a
 * weaker tier than it was recorded at. A record without a known tier promised
 * nothing.
 */
export function weakensTier(recorded: unknown, requested: PrivacyTier): boolean {
  return isTier(recorded) && tierRank(requested) < tierRank(recorded);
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

import { isTier, type PrivacyTier } from "@venicode/venice";

export interface AppConfig {
  cwd: string;
  model: string | null;
  tier: PrivacyTier;
  /** How hard the model should think, where it can be told. */
  effort: string | null;
  /** The most one session may cost, in US dollars; null for no limit. */
  maxCostUsd: number | null;
  /** Base64 of the OS-encrypted key. Never the key itself. */
  apiKeySealed: string | null;
}

export const DEFAULTS: AppConfig = {
  cwd: "",
  model: null,
  tier: "private",
  effort: null,
  maxCostUsd: null,
  apiKeySealed: null,
};

/** A limit is an amount above nothing; anything else is no limit at all. */
export function isCostLimit(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value) && value > 0);
}

/** The name of a model or an effort level: one short line, or null for "not chosen". */
function isName(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value));
}

/**
 * The stored file, read as settings. It can be hand-edited, stale, or written
 * by something else, so each value is taken only when it is what it should
 * be. Anything else becomes the default: a folder that is a number would
 * otherwise reach the window and stop it from starting.
 */
export function readSettings(stored: unknown): AppConfig {
  const from = (typeof stored === "object" && stored !== null ? stored : {}) as Record<string, unknown>;
  return {
    cwd: typeof from.cwd === "string" ? from.cwd : DEFAULTS.cwd,
    model: typeof from.model === "string" && isName(from.model) ? from.model : null,
    // An unknown tier must not get past the privacy checks.
    tier: isTier(from.tier) ? from.tier : DEFAULTS.tier,
    effort: typeof from.effort === "string" && isName(from.effort) ? from.effort : null,
    maxCostUsd: typeof from.maxCostUsd === "number" && isCostLimit(from.maxCostUsd) ? from.maxCostUsd : null,
    apiKeySealed: typeof from.apiKeySealed === "string" ? from.apiKeySealed : null,
  };
}

/** What the window may change. The folder and the key each have their own way in. */
export type SettingsPatch = Partial<Pick<AppConfig, "tier" | "model" | "effort" | "maxCostUsd">>;

/**
 * A change the window asks for, checked value by value. The page is not
 * trusted to send only what its own controls can: one wrong type stored here
 * is read back at the next start.
 */
export function checkPatch(patch: unknown): { ok: true; patch: SettingsPatch } | { ok: false; error: string } {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
    return { ok: false, error: "A change to the settings names the setting and its new value." };
  }
  const checked: SettingsPatch = {};
  for (const [name, value] of Object.entries(patch)) {
    if (name === "tier") {
      if (!isTier(value)) return { ok: false, error: `Unknown privacy tier "${String(value)}".` };
      checked.tier = value;
    } else if (name === "model") {
      if (!isName(value)) return { ok: false, error: "A model is chosen by its name." };
      checked.model = value;
    } else if (name === "effort") {
      if (!isName(value)) return { ok: false, error: "An effort level is chosen by its name." };
      checked.effort = value;
    } else if (name === "maxCostUsd") {
      if (!isCostLimit(value)) return { ok: false, error: "The spending limit is an amount in dollars, more than 0." };
      checked.maxCostUsd = value;
    } else {
      return { ok: false, error: `"${name}" is not a setting the window can change.` };
    }
  }
  return { ok: true, patch: checked };
}

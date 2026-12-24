import { app, safeStorage } from "electron";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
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

const DEFAULTS: AppConfig = {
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

function configPath(): string {
  return join(app.getPath("userData"), "config.json");
}

/**
 * Until the rename the app was called bauta, and Electron kept its settings
 * in a folder of that name. Read from there when the new one has nothing yet;
 * the next save writes them to the new place. On macOS the stored key does
 * not come along — it was encrypted under the old app's keychain entry — so
 * the user is asked for it again.
 */
function legacyConfigPath(): string {
  return join(app.getPath("appData"), "bauta", "config.json");
}

async function readStoredConfig(): Promise<string> {
  try {
    return await readFile(configPath(), "utf8");
  } catch {
    return await readFile(legacyConfigPath(), "utf8");
  }
}

export async function loadConfig(): Promise<AppConfig> {
  try {
    const raw = await readStoredConfig();
    const stored = { ...DEFAULTS, ...(JSON.parse(raw) as Partial<AppConfig>) };
    // A hand-edited or stale config must not carry an unknown tier past the
    // privacy checks.
    if (!isTier(stored.tier)) stored.tier = DEFAULTS.tier;
    if (!isCostLimit(stored.maxCostUsd)) stored.maxCostUsd = null;
    return stored;
  } catch {
    // No folder until the user picks one. Defaulting to the home directory
    // would point an agent that can edit files and run commands at
    // everything the user owns.
    return { ...DEFAULTS };
  }
}

export async function saveConfig(config: AppConfig): Promise<void> {
  await mkdir(app.getPath("userData"), { recursive: true });
  await writeFile(configPath(), JSON.stringify(config, null, 2), "utf8");
}

/**
 * The API key is stored through the OS keychain-backed safeStorage, never as
 * plaintext on disk. If the platform cannot encrypt, we refuse to persist it
 * rather than quietly writing a secret into a json file.
 */
export function sealApiKey(key: string): string | null {
  if (!safeStorage.isEncryptionAvailable()) return null;
  return safeStorage.encryptString(key).toString("base64");
}

export function openApiKey(sealed: string | null): string | null {
  if (!sealed || !safeStorage.isEncryptionAvailable()) return null;
  try {
    return safeStorage.decryptString(Buffer.from(sealed, "base64"));
  } catch {
    return null;
  }
}

/** Env and .env.local still win, so the desktop app matches the CLI. */
export async function resolveApiKey(config: AppConfig): Promise<string | null> {
  if (process.env.VENICE_API_KEY) return process.env.VENICE_API_KEY;
  if (config.cwd) {
    try {
      const text = await readFile(join(config.cwd, ".env.local"), "utf8");
      const match = text.match(/^\s*VENICE_API_KEY\s*=\s*(.+)\s*$/m);
      const value = match?.[1]?.trim().replace(/^["']|["']$/g, "");
      if (value) return value;
    } catch {
      // fall through to the stored key
    }
  }
  return openApiKey(config.apiKeySealed);
}

import { app, safeStorage } from "electron";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { isTier, type PrivacyTier } from "@bauta/venice";

export interface AppConfig {
  cwd: string;
  model: string | null;
  tier: PrivacyTier;
  /** Base64 of the OS-encrypted key. Never the key itself. */
  apiKeySealed: string | null;
}

const DEFAULTS: AppConfig = {
  cwd: "",
  model: null,
  tier: "private",
  apiKeySealed: null,
};

function configPath(): string {
  return join(app.getPath("userData"), "config.json");
}

export async function loadConfig(): Promise<AppConfig> {
  try {
    const raw = await readFile(configPath(), "utf8");
    const stored = { ...DEFAULTS, ...(JSON.parse(raw) as Partial<AppConfig>) };
    // A hand-edited or stale config must not carry an unknown tier past the
    // privacy checks.
    if (!isTier(stored.tier)) stored.tier = DEFAULTS.tier;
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

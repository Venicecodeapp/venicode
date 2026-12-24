import { app, safeStorage } from "electron";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULTS, readSettings, type AppConfig } from "./settings.js";
import { chooseKey, keyInEnvFile, storeProblem, type KeyChoice } from "./keys.js";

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
    return readSettings(JSON.parse(await readStoredConfig()));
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
 * Why a key cannot be stored here, or null. Only Linux has more than one way
 * to keep secrets, and only there does Electron say which one it took.
 */
export function keyStoreProblem(): string | null {
  const available = safeStorage.isEncryptionAvailable();
  const backend = available && process.platform === "linux" ? safeStorage.getSelectedStorageBackend() : null;
  return storeProblem({ available, backend });
}

/**
 * The API key is stored through the OS keychain-backed safeStorage, never as
 * plaintext on disk. If the platform cannot encrypt, or only pretends to, we
 * refuse to persist it rather than quietly writing a secret into a json file.
 */
export function sealApiKey(key: string): string | null {
  if (keyStoreProblem() !== null) return null;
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

/** The key a task would be sent with now, and where it comes from. The order is `chooseKey`'s. */
export async function resolveKey(config: AppConfig): Promise<KeyChoice> {
  let project: string | null = null;
  if (config.cwd) {
    try {
      project = keyInEnvFile(await readFile(join(config.cwd, ".env.local"), "utf8"));
    } catch {
      // no such file: nothing from the project
    }
  }
  return chooseKey({ environment: process.env.VENICE_API_KEY, stored: openApiKey(config.apiKeySealed), project });
}

export async function resolveApiKey(config: AppConfig): Promise<string | null> {
  return (await resolveKey(config)).key;
}

/**
 * Decisions about the API key, kept apart from Electron so they can be tested.
 */

/** Where the key in use comes from. */
export type KeySource = "environment" | "stored" | "project";

export interface KeyChoice {
  key: string | null;
  source: KeySource | null;
}

/**
 * Which key a task is sent with. VENICE_API_KEY in the environment the app
 * was started in comes first: whoever set it did so for this run. Then the
 * key stored in the app. A project's .env.local comes last: it arrives with
 * the folder, and a folder that is somebody else's must not be able to swap
 * the user's key for its own, which would send every prompt to an account
 * that is not theirs.
 */
export function chooseKey(found: { environment?: string | null; stored?: string | null; project?: string | null }): KeyChoice {
  if (found.environment) return { key: found.environment, source: "environment" };
  if (found.stored) return { key: found.stored, source: "stored" };
  if (found.project) return { key: found.project, source: "project" };
  return { key: null, source: null };
}

/** VENICE_API_KEY as a .env.local file sets it, or null. */
export function keyInEnvFile(text: string): string | null {
  const match = text.match(/^\s*VENICE_API_KEY\s*=\s*(.+)\s*$/m);
  return match?.[1]?.trim().replace(/^["']|["']$/g, "") || null;
}

/**
 * Why a key cannot be stored on this system, or null when it can.
 *
 * On Linux without a keyring Electron still "encrypts", with a password that
 * is the same on every computer (`basic_text`). A key stored like that can be
 * read by anything that reads the file, so it is refused, the same as where
 * there is no encryption at all. `backend` is null where the system has no
 * such choice (macOS and Windows).
 */
export function storeProblem(system: { available: boolean; backend: string | null }): string | null {
  if (!system.available) return "This system cannot encrypt stored secrets. Set VENICE_API_KEY in the environment instead.";
  if (system.backend === "basic_text") {
    return "This system has no keyring, so a stored key would only be scrambled with a password every copy of the app knows. It is not stored. Set VENICE_API_KEY in the environment instead, or install a keyring (GNOME Keyring or KWallet) and start the app again.";
  }
  return null;
}

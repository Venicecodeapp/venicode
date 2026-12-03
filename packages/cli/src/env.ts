import { readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Read VENICE_API_KEY from the environment, or from a .env.local beside the
 * project. Deliberately tiny: no dotenv dependency, no implicit globbing of
 * every .env file on disk.
 */
export async function loadApiKey(searchFrom: string): Promise<string | null> {
  if (process.env.VENICE_API_KEY) return process.env.VENICE_API_KEY;

  for (const dir of [searchFrom, process.cwd()]) {
    try {
      const text = await readFile(join(dir, ".env.local"), "utf8");
      const match = text.match(/^\s*VENICE_API_KEY\s*=\s*(.+)\s*$/m);
      const value = match?.[1]?.trim().replace(/^["']|["']$/g, "");
      if (value) return value;
    } catch {
      // not there; try the next location
    }
  }
  return null;
}

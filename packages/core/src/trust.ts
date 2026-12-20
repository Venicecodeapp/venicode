import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { McpConfig } from "./mcp.js";
import { realPath } from "./tools/paths.js";
import { userDir } from "./appdir.js";

/**
 * Which projects the user has agreed to run MCP servers for.
 *
 * `.veniceapp/mcp.json` is a list of commands, and it arrives with whatever
 * repository was just cloned. Starting them unasked is running a stranger's
 * code the moment the folder is opened. So the user approves a project's
 * servers once, and the approval is tied to exactly that configuration:
 * change a command and it is asked again.
 */
interface TrustFile {
  version: 1;
  /** Real path of the project → fingerprint of the approved mcp.json. */
  projects: Record<string, string>;
}

export interface TrustOptions {
  /** Defaults to the user's home folder; the store is ~/.veniceapp/trust.json. */
  home?: string;
}

function storePath(opts: TrustOptions): string {
  return join(userDir(opts.home ?? homedir()), "trust.json");
}

export function hasServers(config: McpConfig): boolean {
  return Object.keys(config.servers).length > 0;
}

/** Stable across key order, different for any change to a command, argument, env or cwd. */
export function mcpFingerprint(config: McpConfig): string {
  const canonical = Object.keys(config.servers)
    .sort()
    .map((name) => {
      const s = config.servers[name]!;
      return [name, s.command, s.args ?? [], Object.entries(s.env ?? {}).sort(), s.cwd ?? null];
    });
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** One line per server, exactly as it would be started, for the user to judge. */
export function describeServers(config: McpConfig): string[] {
  return Object.entries(config.servers).map(([name, s]) => {
    const command = [s.command, ...(s.args ?? [])].join(" ");
    const env = Object.keys(s.env ?? {});
    return `${name}: ${command}${env.length ? `  (env: ${env.join(", ")})` : ""}`;
  });
}

async function readStore(opts: TrustOptions): Promise<TrustFile> {
  try {
    const parsed = JSON.parse(await readFile(storePath(opts), "utf8")) as Partial<TrustFile>;
    return { version: 1, projects: parsed.projects ?? {} };
  } catch {
    return { version: 1, projects: {} };
  }
}

export async function isProjectTrusted(cwd: string, config: McpConfig, opts: TrustOptions = {}): Promise<boolean> {
  if (!hasServers(config)) return true;
  const store = await readStore(opts);
  return store.projects[realPath(cwd)] === mcpFingerprint(config);
}

export async function trustProject(cwd: string, config: McpConfig, opts: TrustOptions = {}): Promise<void> {
  const store = await readStore(opts);
  store.projects[realPath(cwd)] = mcpFingerprint(config);
  await mkdir(userDir(opts.home ?? homedir()), { recursive: true });
  await writeFile(storePath(opts), `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

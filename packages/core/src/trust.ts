import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { McpConfig } from "./mcp.js";
import { isInside, realPath } from "./tools/paths.js";
import { userDir } from "./appdir.js";
import { visible } from "./visible.js";

/**
 * Which projects the user has agreed to run MCP servers for.
 *
 * `.venicode/mcp.json` is a list of commands, and it arrives with whatever
 * repository was just cloned. Starting them unasked is running a stranger's
 * code the moment the folder is opened. So the user approves a project's
 * servers once, and the approval is tied to exactly that configuration:
 * change a command and it is asked again. Change the script a command runs
 * and it is asked again too: `node tools/server.js` is only as safe as
 * tools/server.js was on the day it was approved.
 */
interface TrustFile {
  version: 1;
  /** Real path of the project → fingerprint of the approved mcp.json. */
  projects: Record<string, string>;
}

export interface TrustOptions {
  /** Defaults to the user's home folder; the store is ~/.venicode/trust.json. */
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

/** A script larger than this is not a script; its size and date stand in for its content. */
const MAX_HASHED_BYTES = 8 * 1024 * 1024;

/**
 * The configuration, and the content of every file in the project that a
 * command names. A file outside the project (node itself, a tool installed
 * for the whole machine) is the user's own and is left out.
 */
async function projectFingerprint(cwd: string, config: McpConfig): Promise<string> {
  const root = realPath(cwd);
  const files: Array<[string, string]> = [];
  for (const name of Object.keys(config.servers).sort()) {
    const server = config.servers[name]!;
    const from = server.cwd ? resolve(cwd, server.cwd) : cwd;
    for (const word of [server.command, ...(server.args ?? [])]) {
      // An option may carry the file: --require=./hook.js
      for (const part of new Set([word, word.slice(word.indexOf("=") + 1)])) {
        if (part === "" || part.startsWith("-")) continue;
        const real = realPath(resolve(from, part));
        if (!isInside(root, real) || real === root) continue;
        const mark = await contentMark(real);
        if (mark) files.push([real.slice(root.length), mark]);
      }
    }
  }
  return createHash("sha256").update(mcpFingerprint(config)).update(JSON.stringify(files)).digest("hex");
}

async function contentMark(file: string): Promise<string | null> {
  try {
    const info = await stat(file);
    if (!info.isFile()) return null;
    if (info.size > MAX_HASHED_BYTES) return `${info.size}:${info.mtimeMs}`;
    return createHash("sha256").update(await readFile(file)).digest("hex");
  } catch {
    return null;
  }
}

/** One line per server, exactly as it would be started, for the user to judge. */
export function describeServers(config: McpConfig): string[] {
  return Object.entries(config.servers).map(([name, s]) => {
    const command = [s.command, ...(s.args ?? [])].map(asTyped).join(" ");
    // With their values: NODE_OPTIONS=--require ./x.js is a command of its own.
    const env = Object.entries(s.env ?? {}).map(([key, value]) => `${key}=${clip(asTyped(String(value)))}`);
    const where = s.cwd ? `  (in ${asTyped(s.cwd)})` : "";
    // A name or an argument is the repository's text, and this goes to a terminal.
    return visible(`${name}: ${command}${env.length ? `  (env: ${env.join(", ")})` : ""}${where}`).replace(/\n/g, "␊");
  });
}

/** A word as a shell would need it written, so two arguments never read as three. */
function asTyped(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : JSON.stringify(word);
}

function clip(value: string): string {
  return value.length > 80 ? `${value.slice(0, 80)}…` : value;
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
  return store.projects[realPath(cwd)] === (await projectFingerprint(cwd, config));
}

export async function trustProject(cwd: string, config: McpConfig, opts: TrustOptions = {}): Promise<void> {
  const store = await readStore(opts);
  store.projects[realPath(cwd)] = await projectFingerprint(cwd, config);
  await mkdir(userDir(opts.home ?? homedir()), { recursive: true });
  await writeFile(storePath(opts), `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

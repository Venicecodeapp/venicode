import { readFile } from "node:fs/promises";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Tool } from "./tools/types.js";
import { ToolError } from "./tools/types.js";
import { APP_NAME, projectFile } from "./appdir.js";

export interface McpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface McpConfig {
  servers: Record<string, McpServerConfig>;
}

/**
 * Tool names are flattened into one namespace for the model, so they are
 * prefixed. `__` because function names may only contain [A-Za-z0-9_-]: a
 * colon would be rejected by the API.
 */
export function mcpToolName(server: string, tool: string): string {
  return `mcp__${sanitise(server)}__${sanitise(tool)}`;
}

function sanitise(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, "_");
}

/**
 * Reads `.venicode/mcp.json` (or a project's old `.bauta/mcp.json`). A
 * missing or broken file means no MCP servers.
 */
export async function loadMcpConfig(cwd: string): Promise<McpConfig> {
  return (await readMcpConfig(cwd)).config;
}

/**
 * The same, with what is wrong with the file in words. A file that cannot be
 * used starts nothing, and a session that says nothing about it leaves the
 * user wondering where their tools went.
 */
export async function readMcpConfig(cwd: string): Promise<{ config: McpConfig; problems: string[] }> {
  const none: McpConfig = { servers: {} };
  let raw: string;
  try {
    raw = await readFile(await projectFile(cwd, "mcp.json"), "utf8");
  } catch {
    return { config: none, problems: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { config: none, problems: [`it is not valid JSON (${(err as Error).message.replace(/\s+/g, " ")}), so none of its servers start`] };
  }
  const servers = (parsed as Partial<McpConfig> | null)?.servers;
  if (typeof servers !== "object" || servers === null || Array.isArray(servers)) {
    return { config: none, problems: ['it has no "servers" object, so nothing starts'] };
  }

  const out: Record<string, McpServerConfig> = {};
  const problems: string[] = [];
  for (const [name, value] of Object.entries(servers)) {
    const config = value as Partial<McpServerConfig> | null;
    if (typeof config?.command !== "string" || config.command.length === 0) {
      problems.push(`server "${name}" has no "command" and is skipped`);
      continue;
    }
    out[name] = {
      command: config.command,
      ...(Array.isArray(config.args) ? { args: config.args.map(String) } : {}),
      ...(config.env && typeof config.env === "object" ? { env: config.env } : {}),
      ...(typeof config.cwd === "string" ? { cwd: config.cwd } : {}),
    };
  }
  return { config: { servers: out }, problems };
}

export interface McpConnectionError {
  server: string;
  message: string;
}

/**
 * Live connections to the configured MCP servers.
 *
 * Two rules the rest of the agent relies on:
 *
 * 1. A server that will not start is **reported, not fatal**. Someone else's
 *    broken binary must not take the session down.
 * 2. Every MCP tool is declared `mutates: true`. We cannot know what a
 *    third-party server does, so it runs serially and — since the charter
 *    gives unknown tools no standing rule — needs approval each time.
 */
export class McpHub {
  private constructor(
    private readonly clients: Map<string, Client>,
    private readonly mcpTools: Tool[],
    readonly errors: McpConnectionError[],
  ) {}

  static async connect(
    config: McpConfig,
    opts: { cwd: string; timeoutMs?: number; signal?: AbortSignal } = { cwd: process.cwd() },
  ): Promise<McpHub> {
    const clients = new Map<string, Client>();
    const tools: Tool[] = [];
    const errors: McpConnectionError[] = [];

    await Promise.all(
      Object.entries(config.servers).map(async ([name, server]) => {
        const client = new Client({ name: APP_NAME, version: "0.1.0" });
        /** The server's process, kept here because the client forgets it as soon as it begins to close. */
        let pid: number | null = null;
        /** Ends the wait when the user stops waiting. */
        const giveUp = (): void => void client.close().catch(() => {});
        opts.signal?.addEventListener("abort", giveUp, { once: true });
        try {
          if (opts.signal?.aborted) throw new Error("stopped before it started");
          const transport = new StdioClientTransport({
            command: server.command,
            args: server.args ?? [],
            cwd: server.cwd ?? opts.cwd,
            // Only what the server was explicitly given, plus PATH so the
            // command resolves. The agent's own environment — which may hold
            // the Venice key — is not handed to third-party processes.
            env: { PATH: process.env.PATH ?? "", ...server.env },
            stderr: "ignore",
          });
          const start = transport.start.bind(transport);
          transport.start = async () => {
            await start();
            pid = transport.pid;
          };
          await client.connect(transport, { timeout: opts.timeoutMs ?? 10_000 });
          clients.set(name, client);

          const listed = await client.listTools();
          for (const tool of listed.tools) {
            tools.push(wrap(name, client, tool));
          }
        } catch (err) {
          errors.push({ server: name, message: opts.signal?.aborted ? "stopped before it had started" : (err as Error).message });
          // A server that started and then failed the handshake is still a
          // running process. It is closed here and waited for, so that
          // nothing is left behind when the app quits a moment later.
          clients.delete(name);
          await client.close().catch(() => {});
          // When the handshake fails the client closes itself first, and then
          // the call above returns at once with the process still running.
          if (pid !== null) await endProcess(pid);
        } finally {
          opts.signal?.removeEventListener("abort", giveUp);
        }
      }),
    );

    return new McpHub(clients, tools, errors);
  }

  tools(): Tool[] {
    return this.mcpTools;
  }

  async close(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close().catch(() => {})));
    this.clients.clear();
  }
}

/** End a process that owes nobody an answer, and wait until it is gone: a second to leave by itself, then by force. */
async function endProcess(pid: number): Promise<void> {
  const send = (signal: NodeJS.Signals | 0): boolean => {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false; // Gone.
    }
  };
  const goneWithin = async (ms: number): Promise<boolean> => {
    for (const end = Date.now() + ms; Date.now() < end; ) {
      if (!send(0)) return true;
      await new Promise((done) => setTimeout(done, 25));
    }
    return !send(0);
  };
  if (!send("SIGTERM") || (await goneWithin(1_000))) return;
  send("SIGKILL");
  await goneWithin(1_000);
}

interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

function wrap(server: string, client: Client, descriptor: McpToolDescriptor): Tool {
  return {
    name: mcpToolName(server, descriptor.name),
    description: `[${server}] ${descriptor.description ?? descriptor.name}`,
    // The server owns the schema. We pass arguments through unchanged rather
    // than re-deriving a zod type from JSON Schema: a lossy translation here
    // would reject valid calls the server would have accepted.
    schema: z.record(z.string(), z.unknown()).default({}),
    jsonSchema: isSchemaObject(descriptor.inputSchema)
      ? descriptor.inputSchema
      : { type: "object", properties: {} },
    mutates: true,
    async execute(input) {
      const result = await client.callTool({
        name: descriptor.name,
        arguments: input as Record<string, unknown>,
      });
      if (result.isError) {
        throw new ToolError(renderContent(result.content) || `${descriptor.name} failed`);
      }
      return renderContent(result.content) || "(no output)";
    },
  };
}

function isSchemaObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** MCP replies are a content array; the model wants text. */
export function renderContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((part: unknown) => {
      const block = part as { type?: string; text?: string; mimeType?: string; uri?: string };
      if (block?.type === "text" && typeof block.text === "string") return block.text;
      if (block?.type === "image") return `[image ${block.mimeType ?? "binary"}]`;
      if (block?.type === "resource") return `[resource ${block.uri ?? ""}]`.trim();
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

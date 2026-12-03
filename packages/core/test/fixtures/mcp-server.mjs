#!/usr/bin/env node
// A minimal real MCP server over stdio, used so the MCP tests exercise the
// actual protocol and a real child process — not a mock of one.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "fixture", version: "0.0.1" });

server.registerTool(
  "echo",
  {
    description: "Echo a phrase back",
    inputSchema: { phrase: z.string().describe("what to say") },
  },
  async ({ phrase }) => ({ content: [{ type: "text", text: `echo: ${phrase}` }] }),
);

server.registerTool(
  "explode",
  { description: "Always fails", inputSchema: {} },
  async () => ({ content: [{ type: "text", text: "boom" }], isError: true }),
);

server.registerTool(
  "secret",
  { description: "Reports whether a secret leaked into its environment", inputSchema: {} },
  async () => ({
    content: [{ type: "text", text: `VENICE_API_KEY=${process.env.VENICE_API_KEY ?? "(unset)"}` }],
  }),
);

await server.connect(new StdioServerTransport());

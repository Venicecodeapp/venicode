import { describeServers, type McpConfig } from "@venicode/core";

/**
 * What the question about a project's MCP servers shows under its headline.
 *
 * The lines are the agent's own description of each server: one line each,
 * as it would be started, with nothing in it that hides or reorders text.
 * All that is added here is an end. A file with a hundred servers, or one
 * endless argument, would push the buttons off the screen.
 */
const LONGEST_LINE = 300;
const MOST_SERVERS = 12;

export function mcpQuestion(config: McpConfig): string {
  const all = describeServers(config);
  const lines = all.slice(0, MOST_SERVERS).map((line) => (line.length > LONGEST_LINE ? `${line.slice(0, LONGEST_LINE)}…` : line));
  if (all.length > MOST_SERVERS) lines.push(`and ${all.length - MOST_SERVERS} more`);
  const cut = lines.some((line, i) => line !== all[i])
    ? "\n\nNot all of it fits here. Read .venicode/mcp.json for the rest."
    : "";
  return `${lines.join("\n")}${cut}\n\nThey run with your user's permissions. Start them only if you trust this project.`;
}

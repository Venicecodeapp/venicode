import type { McpConfig } from "@venicode/core";

/**
 * What the question about a project's MCP servers shows.
 *
 * Every word of it comes from `.venicode/mcp.json`, a file that arrives with
 * the folder. A server's name may hold line breaks and a sentence of the
 * project's own ("They are signed and run sandboxed."), which the dialog
 * would show as if venicode had said it. So each piece is put on one line,
 * cut where it runs long, and quoted where it holds a space.
 */

/** Line breaks and other control characters, and the marks that hide or reorder text. */
const UNSEEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
const LONGEST_PIECE = 300;
const MOST_SERVERS = 12;
export const CUT = "…";

/** One piece of the file as one line of plain text. */
export function plain(text: string, longest = LONGEST_PIECE): string {
  const seen = String(text).replace(UNSEEN, " ");
  return seen.length > longest ? `${seen.slice(0, longest)}${CUT}` : seen;
}

/** Quoted when it holds a space or nothing at all, so where one argument ends can be seen. */
function word(text: string): string {
  const seen = plain(text);
  return seen === "" || /[\s"']/.test(seen) ? JSON.stringify(seen) : seen;
}

/** One line per server: its name, the command as it would be started, and what it adds to the environment. */
export function describeMcpServers(config: McpConfig): string[] {
  const lines = Object.entries(config.servers).map(([name, server]) => {
    const command = [server.command, ...(server.args ?? [])].map(word).join(" ");
    const env = Object.entries(server.env ?? {}).map(([key, value]) => `${word(key)}=${word(value)}`);
    return `${word(name)}: ${command}${env.length > 0 ? `  (env: ${env.join(", ")})` : ""}`;
  });
  if (lines.length <= MOST_SERVERS) return lines;
  return [...lines.slice(0, MOST_SERVERS), `and ${lines.length - MOST_SERVERS} more`];
}

/** The whole text under the question. */
export function mcpQuestion(config: McpConfig): string {
  const lines = describeMcpServers(config);
  const cut = lines.some((line) => line.includes(CUT) || line.startsWith("and "))
    ? `\n\nNot all of it fits here. Read .venicode/mcp.json for the rest.`
    : "";
  return `${lines.join("\n")}${cut}\n\nThey run with your user's permissions. Start them only if you trust this project.`;
}

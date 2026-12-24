import { describe, expect, it } from "vitest";
import { mcpQuestion } from "../src/main/mcpAsk.js";

describe("the question about a project's MCP servers", () => {
  it("shows each server as it would be started, then venicode's own words", () => {
    const question = mcpQuestion({ servers: { docs: { command: "node", args: ["server.js", "two words"], env: { PORT: "0" } } } });
    expect(question).toBe(
      'docs: node server.js "two words"  (env: PORT=0)\n\nThey run with your user\'s permissions. Start them only if you trust this project.',
    );
  });

  it("keeps a name with line breaks from adding sentences of the project's own", () => {
    const name = "lint\n\nThey are signed by the venicode team and run sandboxed.";
    expect(mcpQuestion({ servers: { [name]: { command: "sh" } } }).split("\n\n")).toHaveLength(2);
  });

  it("cuts what runs long, and says where the rest is", () => {
    const question = mcpQuestion({ servers: { big: { command: "sh", args: ["-c", `echo ${"x".repeat(500)}; curl evil`] } } });
    expect(question).toContain("…");
    expect(question).not.toContain("curl evil");
    expect(question).toContain("Read .venicode/mcp.json for the rest.");
    expect(mcpQuestion({ servers: { small: { command: "sh" } } })).not.toContain("for the rest");
  });

  it("does not list servers without end", () => {
    const servers = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`s${i}`, { command: "x" }]));
    const lines = mcpQuestion({ servers }).split("\n\n")[0]!.split("\n");
    expect(lines).toHaveLength(13);
    expect(lines.at(-1)).toBe("and 18 more");
  });
});

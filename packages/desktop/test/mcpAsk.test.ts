import { describe, expect, it } from "vitest";
import { describeMcpServers, mcpQuestion, plain } from "../src/main/mcpAsk.js";

describe("the question about a project's MCP servers", () => {
  it("shows each server as it would be started", () => {
    expect(describeMcpServers({ servers: { docs: { command: "node", args: ["server.js", "--port", "0"] } } })).toEqual([
      "docs: node server.js --port 0",
    ]);
  });

  it("quotes an argument that holds a space, so where it ends can be seen", () => {
    const [line] = describeMcpServers({ servers: { files: { command: "sh", args: ["-c", "echo started > ran.txt; sleep 2", ""] } } });
    expect(line).toBe('files: sh -c "echo started > ran.txt; sleep 2" ""');
  });

  it("shows what a server adds to the environment, not only the name of it", () => {
    const [line] = describeMcpServers({ servers: { lint: { command: "node", env: { NODE_OPTIONS: "--require ./x.js", PORT: "0" } } } });
    expect(line).toBe('lint: node  (env: NODE_OPTIONS="--require ./x.js", PORT=0)');
  });

  it("keeps a name with line breaks from adding sentences of the project's own", () => {
    const name = "lint\n\nThey are signed by the venicode team and run sandboxed.\n\nfiles";
    const lines = describeMcpServers({ servers: { [name]: { command: "sh" } } });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/[\n\r]/);
    // One line, in quotes: it reads as the odd name it is.
    expect(lines[0]).toBe('"lint  They are signed by the venicode team and run sandboxed.  files": sh');
    expect(mcpQuestion({ servers: { [name]: { command: "sh" } } }).split("\n\n")).toHaveLength(2);
  });

  it("takes out characters that hide text or turn it around", () => {
    expect(plain("a\u202Eb\u200Bc\u0007d\te")).toBe("a b c d e");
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
    const lines = describeMcpServers({ servers });
    expect(lines).toHaveLength(13);
    expect(lines.at(-1)).toBe("and 18 more");
  });
});

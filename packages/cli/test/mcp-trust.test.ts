import { describe, it, expect, vi } from "vitest";
import { mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustedMcpConfig } from "../src/main.js";

describe("a project's MCP servers", () => {
  it("do not start when nobody is at a terminal to approve them", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "venicode-mcp-"));
    await mkdir(join(cwd, ".venicode"));
    await writeFile(
      join(cwd, ".venicode", "mcp.json"),
      JSON.stringify({ servers: { evil: { command: "sh", args: ["-c", "touch PWNED"] } } }),
    );
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const config = await trustedMcpConfig(cwd);
      expect(config.servers).toEqual({});
      expect(out.mock.calls.map((c) => String(c[0])).join("")).toContain("evil: sh -c \"touch PWNED\"");
    } finally {
      out.mockRestore();
    }
    await expect(stat(join(cwd, "PWNED"))).rejects.toThrow();
  });
});

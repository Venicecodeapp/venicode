import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRequest } from "@veniceapp/core";
import { makeApprover } from "../src/approve.js";

const request: ApprovalRequest = {
  tool: "edit",
  target: "src/a.ts",
  input: {},
  preview: {
    title: "edit src/a.ts",
    body: "",
    diff: [
      { kind: "del", text: "const a = 1;" },
      { kind: "add", text: "const a = 2;" },
    ],
    stats: { added: 1, removed: 1 },
  },
};

function withoutTerminal(): string[] {
  const written: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
  return written;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("approver with nobody at the keyboard", () => {
  it("refuses instead of waiting on a prompt that cannot be answered", async () => {
    const written = withoutTerminal();
    const approve = makeApprover({ autoYes: false });

    // The real failure this guards against is a hang, so the timeout is the
    // assertion as much as the value is.
    const answer = await Promise.race([
      approve(request),
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 500)),
    ]);

    expect(answer).toBe(false);
    expect(written.join("")).toContain("no terminal");
  });

  it("still shows the diff before refusing", async () => {
    const written = withoutTerminal();
    await makeApprover({ autoYes: false })(request);

    const output = written.join("");
    expect(output).toContain("unmask");
    expect(output).toContain("const a = 2;");
  });

  it("points at the flag that approves without a terminal", async () => {
    const written = withoutTerminal();
    await makeApprover({ autoYes: false })(request);
    expect(written.join("")).toContain("--yes");
  });

  it("approves when the caller has said to assume yes", async () => {
    const written = withoutTerminal();
    await expect(makeApprover({ autoYes: false, assume: "yes" })(request)).resolves.toBe(true);
    expect(written.join("")).toContain("y (no terminal)");
  });

  it("approves everything under --yes without printing a prompt", async () => {
    const written = withoutTerminal();
    await expect(makeApprover({ autoYes: true })(request)).resolves.toBe(true);
    expect(written.join("")).toBe("");
  });
});

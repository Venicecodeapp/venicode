import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Daybook } from "@venicode/core";
import { main } from "../src/main.js";

afterEach(() => vi.restoreAllMocks());

it("--delete removes one session, and only when somebody said yes", async () => {
  const written: string[] = [];
  for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, "write").mockImplementation((text) => (written.push(String(text)), true));
  const cwd = await mkdtemp(join(tmpdir(), "venicode-delete-"));
  const init = { cwd, model: "m", tier: "private" as const, task: "t" };
  const [gone, kept] = [await Daybook.create(cwd, init), await Daybook.create(cwd, init)];
  const run = (...args: string[]) => main(["--cwd", cwd, "--no-update-check", ...args]);

  // No terminal here, so there is nobody to ask.
  expect(await run("--delete", gone.id)).toBe(1);
  expect(await run("--delete", "../../src", "--yes")).toBe(1);
  expect(await Daybook.list(cwd)).toHaveLength(2);

  expect(await run("--delete", gone.id, "--yes")).toBe(0);
  expect((await Daybook.list(cwd)).map((s) => s.id)).toEqual([kept.id]);
  expect(written.join("")).toContain(`Deleted ${gone.id}.`);
});

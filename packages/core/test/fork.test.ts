import { describe, it, expect } from "vitest";
import { realpathSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Charter, Daybook } from "../src/index.js";

const project = (): Promise<string> => mkdtemp(join(tmpdir(), "venicode-fork-"));

describe("a copy of a session", () => {
  it("holds the conversation up to a point and leaves the original alone", async () => {
    const cwd = await project();
    const home = await project();
    const first = await Daybook.create(cwd, { cwd, model: "m", tier: "private", task: "fix it" }, { home });
    await first.append({ role: "system", content: "s" });
    await first.append({ role: "user", content: "fix it" });
    await first.append({ role: "assistant", content: "", tool_calls: [{ id: "a", type: "function", function: { name: "read", arguments: "{}" } }] });
    await first.append({ role: "tool", tool_call_id: "a", content: "text" });
    await first.append({ role: "assistant", content: "done" });
    await first.append({ role: "user", content: "now the other one" });
    await first.close();

    // A cut that would land on a tool result moves back to before the call.
    const copy = await Daybook.fork(cwd, first.id, { home, upTo: 3 });
    expect(copy.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(copy.info).toMatchObject({ forkedFrom: first.id, task: "fix it", tier: "private" });
    expect(copy.info.foreign).toBeUndefined();

    // Cut before the first request, it is listed under what is asked next.
    const fresh = await Daybook.fork(cwd, first.id, { home, upTo: 1 });
    await fresh.append({ role: "user", content: "something else" });
    await fresh.setTurns(1);
    await fresh.close();
    expect((await Daybook.open(cwd, fresh.id, { home })).info.task).toBe("something else");

    const whole = await Daybook.fork(cwd, first.id, { home, title: "second try" });
    expect(whole.messages).toHaveLength(6);
    expect((await Daybook.open(cwd, whole.id, { home })).info.title).toBe("second try");
    expect((await Daybook.open(cwd, first.id, { home })).messages).toHaveLength(6);
  });

  it("can be named and unnamed", async () => {
    const cwd = await project();
    const home = await project();
    const db = await Daybook.create(cwd, { cwd, model: "m", tier: "private", task: "fix it" }, { home });
    await db.setTitle("  the  login bug \n");
    expect((await Daybook.list(cwd, { home }))[0]!.title).toBe("the login bug");
    await db.setTitle();
    expect((await Daybook.list(cwd, { home }))[0]!.title).toBeUndefined();
  });
});

describe("a rule saved from an approval", () => {
  it("is written to the user's own charter and holds in the next session", async () => {
    const home = await project();
    const cwd = await project();
    const charter = await Charter.load(cwd, { home });
    expect(charter.decide("bash", "pnpm test")).toBe("ask");
    expect(await charter.allowAlways("bash", "pnpm test", { home })).toBeNull();
    expect(charter.decide("bash", "pnpm test")).toBe("allow");

    const next = await Charter.load(cwd, { home });
    expect(next.decide("bash", "pnpm test")).toBe("allow");
    expect(next.decide("bash", "pnpm test --update")).toBe("ask");
    // Agreed to here, not in whatever folder is opened next.
    expect((await Charter.load(await project(), { home })).decide("bash", "pnpm test")).toBe("ask");
    expect(new Charter().decide("bash", "pnpm test")).toBe("ask");
    expect(JSON.parse(await readFile(join(home, ".venicode", "charter.json"), "utf8")).rules).toEqual([{ tool: "bash", match: "pnpm test", decision: "allow", project: realpathSync.native(cwd) }]);
  });

  it("is not saved for a chain, a pattern or a secret", async () => {
    const home = await project();
    const charter = await Charter.load(await project(), { home });
    expect(await charter.allowAlways("bash", "pnpm test; rm -rf src", { home })).toContain("one plain command");
    expect(await charter.allowAlways("bash", "rm *", { home })).toContain("pattern");
    expect(await charter.allowAlways("read", ".env", { home })).toContain("never allowed");
    expect(charter.decide("read", ".env")).toBe("deny");
    await expect(readFile(join(home, ".venicode", "charter.json"), "utf8")).rejects.toThrow();
  });
});

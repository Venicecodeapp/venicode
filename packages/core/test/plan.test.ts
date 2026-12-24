import { describe, it, expect } from "vitest";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { Agent, type AgentEvent } from "../src/agent.js";
import { ToolRegistry, DEFAULT_TOOLS } from "../src/tools/registry.js";
import { defineTool } from "../src/tools/types.js";
import { asImage, imageProblem, loadImage } from "../src/images.js";
import { withoutNotes } from "../src/notes.js";
import { callsTools, says, scriptedClient, tempProject } from "./helpers.js";
import { writeFile } from "node:fs/promises";

const sent = (requests: any[], i: number) => requests[i].messages.filter((m: any) => m.role === "user").at(-1).content;

describe("plan mode", () => {
  let ran = false;
  const foreign = defineTool({
    name: "mcp__x__do", description: "", mutates: true, schema: z.object({}),
    execute: async () => ((ran = true), "did it"),
  });

  it("changes nothing, even when everything would be approved", async () => {
    const cwd = await tempProject({ "a.ts": "0" });
    const events: AgentEvent[] = [];
    let asked = 0;
    const { client, requests } = scriptedClient([
      callsTools([{ name: "read", args: { path: "a.ts" } }]),
      callsTools([
        { name: "write", args: { path: "a.ts", content: "1" } },
        { name: "edit", args: { path: "a.ts", old_string: "0", new_string: "1" } },
        { name: "bash", args: { command: "touch made" } },
        { name: "bash", args: { command: "git status && touch made" } },
        { name: "bash", args: { command: "ls" } },
        { name: "mcp__x__do", args: {} },
      ]),
      says("1. Change a.ts"),
    ]);
    const agent = new Agent({
      client, model: "m", cwd, registry: new ToolRegistry([...DEFAULT_TOOLS, foreign]),
      approve: async () => (asked++, true), onEvent: (e) => events.push(e),
    });
    const result = await agent.run("improve it", { plan: true });

    expect(result.finalText).toBe("1. Change a.ts");
    expect(await readFile(join(cwd, "a.ts"), "utf8")).toBe("0");
    await expect(access(join(cwd, "made"))).rejects.toThrow();
    expect([ran, asked]).toEqual([false, 0]);
    const ends = events.filter((e) => e.type === "tool-end").map((e) => e.ok);
    expect(ends).toEqual([true, false, false, false, false, true, false]); // read and ls

    const offered = (requests[0] as any).tools.map((t: any) => t.function.name);
    expect(offered.sort()).toEqual(["bash", "explore", "fetch", "glob", "grep", "process", "read", "search", "todo"]);
    expect(sent(requests, 0)).toContain("Plan mode is on");
    expect(withoutNotes(sent(requests, 0))).toBe("improve it");
  });

  it("is over once the plan is carried out, and the model is told", async () => {
    const cwd = await tempProject();
    const { client, requests } = scriptedClient([
      says("the plan"),
      callsTools([{ name: "write", args: { path: "a.ts", content: "1" } }]), says("done"),
      says("sure"),
    ]);
    const agent = new Agent({ client, model: "m", cwd, approve: async () => true });
    await agent.run("make a.ts", { plan: true });
    await agent.run("Go ahead with the plan.");
    expect(sent(requests, 1)).toContain("Plan mode is off");
    expect(await readFile(join(cwd, "a.ts"), "utf8")).toBe("1");
    await agent.run("thanks");
    expect(sent(requests, 3)).toBe("thanks");
  });
});

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe("pictures", () => {
  it("are known by what they are, not by their name", () => {
    expect(asImage("shot.txt", PNG)).toEqual({ name: "shot.txt", mediaType: "image/png", data: Buffer.from(PNG).toString("base64") });
    expect(asImage("a", Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])).mediaType).toBe("image/jpeg");
    expect(asImage("a", new TextEncoder().encode("RIFF0000WEBPVP8 ")).mediaType).toBe("image/webp");
    expect(() => asImage("notes.png", new TextEncoder().encode("SECRET=1"))).toThrow("not a PNG, JPEG or WebP");
    expect(() => asImage("logo.svg", new TextEncoder().encode("<svg/>"))).toThrow();
    const big = new Uint8Array(11 * 1024 * 1024);
    big.set(PNG);
    expect(() => asImage("big.png", big)).toThrow("larger than 10 MB");
  });

  it("are found by a path as a terminal pastes it", async () => {
    const cwd = await tempProject();
    await writeFile(join(cwd, "my shot.png"), PNG);
    for (const typed of ["my shot.png", '"my shot.png"', " 'my shot.png' ", ...(process.platform === "win32" ? [] : ["my\\ shot.png"])]) {
      expect((await loadImage(typed, cwd)).name, typed).toBe("my shot.png");
    }
    await expect(loadImage("nope.png", cwd)).rejects.toThrow("There is no file at nope.png.");
    await expect(loadImage(".", cwd)).rejects.toThrow("There is no file");
  });

  it("are refused for a model that cannot take them", () => {
    const model = (maxImages: number) => ({ id: "m", maxImages }) as never;
    expect(imageProblem(model(0), 1)).toBe("m cannot look at pictures.");
    expect(imageProblem(model(1), 2)).toBe("m takes at most 1 picture at a time.");
    expect(imageProblem(model(2), 2)).toBeNull();
    expect(imageProblem(model(0), 0)).toBeNull();
  });

  it("go with their message, and the oldest make room for new ones", async () => {
    const { client, requests } = scriptedClient([says("a"), says("b")]);
    const agent = new Agent({ client, model: "m", cwd: await tempProject(), maxImages: 1 });
    await agent.run("first", { images: [asImage("old.png", PNG)] });
    await agent.run("second", { images: [asImage("new.png", PNG)] });

    const users = (i: number) => (requests[i] as any).messages.filter((m: any) => m.role === "user").map((m: any) => m.content);
    expect(users(0)[0]).toMatchObject([{ text: "first" }, { type: "image_url" }]);
    expect(users(1)[0]).toContain("No longer attached: old.png");
    expect(users(1)[1]).toMatchObject([{ text: "second" }, { type: "image_url" }]);
    expect(agent.messages.filter((m) => m.images)).toHaveLength(2); // the record keeps both
  });
});

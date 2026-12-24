import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { PIPED_LIMIT, readPiped } from "../src/stdin.js";

describe("what is piped in", () => {
  it("is read to its end", async () => {
    const input = new PassThrough();
    const read = readPiped(input, { patienceMs: null });
    input.write("fix ");
    input.end("it\n");
    await expect(read).resolves.toEqual({ kind: "text", text: "fix it\n" });
  });

  it("is nothing when the input is empty", async () => {
    const input = new PassThrough();
    input.end();
    await expect(readPiped(input, { patienceMs: 1000 })).resolves.toEqual({ kind: "text", text: "" });
  });

  it("is given up on when the input is open and says nothing", async () => {
    const input = new PassThrough();
    const started = Date.now();
    await expect(readPiped(input, { patienceMs: 50 })).resolves.toEqual({ kind: "silent" });
    expect(Date.now() - started).toBeLessThan(500);
    expect(input.isPaused()).toBe(true);
  });

  it("is read whole once it has begun, however slowly the rest comes", async () => {
    const input = new PassThrough();
    const read = readPiped(input, { patienceMs: 50 });
    input.write("a");
    setTimeout(() => input.end("b"), 150);
    await expect(read).resolves.toEqual({ kind: "text", text: "ab" });
  });

  it("is refused beyond a megabyte", async () => {
    expect(PIPED_LIMIT).toBe(1024 * 1024);
    const input = new PassThrough();
    const read = readPiped(input, { patienceMs: null });
    input.write(Buffer.alloc(PIPED_LIMIT, 97));
    input.write("b");
    await expect(read).resolves.toEqual({ kind: "too-large" });

    const exact = new PassThrough();
    const whole = readPiped(exact, { patienceMs: null });
    exact.end(Buffer.alloc(PIPED_LIMIT, 97));
    expect((await whole).kind).toBe("text");
  });

  it("keeps a character whole that arrives in two pieces", async () => {
    const input = new PassThrough();
    const read = readPiped(input, { patienceMs: null });
    const bytes = Buffer.from("\u{1f600}", "utf8");
    input.write(bytes.subarray(0, 2));
    input.end(bytes.subarray(2));
    await expect(read).resolves.toEqual({ kind: "text", text: "\u{1f600}" });
  });
});

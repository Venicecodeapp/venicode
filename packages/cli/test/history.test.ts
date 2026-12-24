import { mkdtemp, readFile, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HISTORY_LINES, historyFile, looksSecret, readHistory, rememberLine, worthKeeping } from "../src/history.js";

const home = () => mkdtemp(join(tmpdir(), "venicode-history-"));

describe("what goes into the history", () => {
  it("is an ordinary line", () => {
    expect(worthKeeping("fix the login page")).toBe(true);
    expect(worthKeeping("look at @packages/cli/src/tui/input.ts and src/very/long/path/to/a/file/that/goes/on.ts")).toBe(true);
    expect(worthKeeping("/model deepseek-v4-pro-0813")).toBe(true);
  });

  it("is never a line that begins with a space, or an empty one", () => {
    expect(worthKeeping(" fix the login page")).toBe(false);
    expect(worthKeeping("")).toBe(false);
    expect(worthKeeping("\n")).toBe(false);
  });

  it("is never a line that looks as if it holds a key or a token", () => {
    for (const line of [
      "use sk-abcdefghijklmnopqrstuvwx for this",
      "my token is ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "export VENICE_API_KEY=abc123def456",
      "api_key: 'hunter2hunter2'",
      "password = correcthorse",
      "Authorization: Bearer abcdef123456",
      "AKIAIOSFODNN7EXAMPLE is the id",
      "xoxb-123456789012-abcdefghij",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N",
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "try 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    ]) {
      expect(looksSecret(line), line).toBe(true);
    }
  });

  it("is still a line that only talks about tokens and keys", () => {
    for (const line of ["count the tokens in the ledger", "why is the api key not read from .env.local?", "rename the password field"]) {
      expect(looksSecret(line), line).toBe(false);
    }
  });
});

describe("the history file", () => {
  it("is empty when there is none", async () => {
    expect(await readHistory(await home())).toEqual([]);
  });

  it("keeps what was sent, oldest first, a message of several lines included", async () => {
    const at = await home();
    expect(await rememberLine("first", at)).toBe(true);
    expect(await rememberLine("second\nwith a line", at)).toBe(true);
    expect(await readHistory(at)).toEqual(["first", "second\nwith a line"]);
  });

  it("can be read by its owner alone", async () => {
    const at = await home();
    await rememberLine("first", at);
    await rememberLine("second", at);
    // Windows has no such bits to look at.
    if (process.platform !== "win32") expect((await stat(historyFile(at))).mode & 0o777).toBe(0o600);
  });

  it("writes nothing for a line that is not kept", async () => {
    const at = await home();
    expect(await rememberLine(" not this one", at)).toBe(false);
    expect(await rememberLine("key sk-abcdefghijklmnopqrstuvwx", at)).toBe(false);
    await expect(stat(historyFile(at))).rejects.toThrow();
  });

  it("keeps a line sent twice running once", async () => {
    const at = await home();
    await rememberLine("again", at);
    expect(await rememberLine("again", at)).toBe(false);
    await rememberLine("other", at);
    await rememberLine("again", at);
    expect(await readHistory(at)).toEqual(["again", "other", "again"]);
  });

  it("holds the last five hundred lines and no more", async () => {
    const at = await home();
    await mkdir(join(at, ".venicode"), { recursive: true });
    const old = Array.from({ length: HISTORY_LINES + 20 }, (_, i) => JSON.stringify(`line number ${i}`));
    await writeFile(historyFile(at), old.join("\n") + "\n", "utf8");
    await rememberLine("the newest", at);
    const kept = await readHistory(at);
    expect(kept).toHaveLength(HISTORY_LINES);
    expect(kept.at(-1)).toBe("the newest");
    expect(kept[0]).toBe("line number 21");
    expect((await readFile(historyFile(at), "utf8")).trim().split("\n")).toHaveLength(HISTORY_LINES);
  });

  it("passes by a row it cannot read", async () => {
    const at = await home();
    await mkdir(join(at, ".venicode"), { recursive: true });
    await writeFile(historyFile(at), '"good"\nnot json\n{"an":"object"}\n\n"also good"\n', "utf8");
    expect(await readHistory(at)).toEqual(["good", "also good"]);
  });

  it("gives up quietly when the folder cannot be written", async () => {
    const at = await home();
    // A file where the folder should be.
    await writeFile(join(at, ".venicode"), "in the way", "utf8");
    expect(await rememberLine("first", at)).toBe(false);
  });
});

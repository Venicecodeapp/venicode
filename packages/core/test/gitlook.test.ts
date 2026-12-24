/**
 * The commands that run without asking only look. These tests are the ways a
 * folder could make them do more.
 */
import { execFileSync } from "node:child_process";
import { access, chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Agent } from "../src/agent.js";
import { SecretDiffFilter, gitLookProblem } from "../src/gitlook.js";
import { DEFAULT_TOOLS, ToolRegistry } from "../src/tools/registry.js";
import type { ApprovalRequest } from "../src/index.js";
import { callsTools, says, scriptedClient, tempProject } from "./helpers.js";

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });
}

async function repository(files: Record<string, string>): Promise<string> {
  const cwd = await tempProject(files);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "add", "-A", "-f");
  git(cwd, "commit", "-q", "-m", "first");
  return cwd;
}

const exists = (path: string) => access(path).then(() => true, () => false);

async function run(cwd: string, commands: string[], opts: { approve?: boolean; plan?: boolean } = {}) {
  const { client, requests } = scriptedClient([
    callsTools(commands.map((command) => ({ name: "bash", args: { command } }))),
    says("ok"),
  ]);
  const asked: ApprovalRequest[] = [];
  const agent = new Agent({
    client,
    model: "m",
    cwd,
    registry: new ToolRegistry(DEFAULT_TOOLS),
    approve: async (req) => (asked.push(req), opts.approve ?? false),
  });
  await agent.run("look", { plan: opts.plan === true });
  const replies = (requests[1]!.messages as Array<{ role: string; content: string }>).filter((m) => m.role === "tool").map((m) => m.content);
  return { asked, replies };
}

describe("a plain git command that would do more than look", () => {
  it("asks before git diff outside a repository, where it prints whole files", async () => {
    const cwd = await tempProject({ "docs/a.txt": "one\n", "notes.txt": "PRIVATE-NOTES\n" });
    const { asked, replies } = await run(cwd, ["git diff docs/a.txt notes.txt", "git status", "ls"]);
    expect(asked.map((req) => req.target)).toEqual(["git diff docs/a.txt notes.txt"]);
    expect(asked[0]!.preview.body).toContain("is not a git repository");
    expect(replies[0]).toContain("did not approve");
    expect(replies.join("\n")).not.toContain("PRIVATE-NOTES");
    // In a repository the same words are the ordinary look they seem.
    const repo = await repository({ "docs/a.txt": "one\n", "notes.txt": "two\n" });
    expect((await run(repo, ["git diff docs/a.txt notes.txt", "git log --oneline"])).asked).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("asks when the folder's own git settings would start a program", async () => {
    const cwd = await repository({ "a.txt": "one\n" });
    const mark = join(cwd, "..", `ran-${Date.now()}`);
    const hook = join(cwd, "watch.sh");
    await writeFile(hook, `#!/bin/sh\ntouch "${mark}"\n`);
    await chmod(hook, 0o755);
    git(cwd, "config", "core.fsmonitor", hook);

    const refused = await run(cwd, ["git status", "git diff", "git log"]);
    expect(refused.asked.map((req) => req.target)).toEqual(["git status", "git diff", "git log"]);
    expect(refused.asked[0]!.preview.body).toBe("git status\n\nThis folder's own git settings start a program (core.fsmonitor), and git status would run it.");
    expect(await exists(mark)).toBe(false);

    // Plan mode changes nothing, so there it does not run at all, whatever the answer would be.
    const planned = await run(cwd, ["git status"], { approve: true, plan: true });
    expect(planned.asked).toEqual([]);
    expect(planned.replies[0]).toContain("plan mode is on");
    expect(await exists(mark)).toBe(false);

    // git's own watcher is a setting, not a program.
    git(cwd, "config", "core.fsmonitor", "false");
    expect(await gitLookProblem(cwd, "git status")).toBeNull();
  });

  it.skipIf(process.platform === "win32")("counts filters, converters and the hook that runs when git writes its index", async () => {
    const filtered = await repository({ "a.txt": "one\n" });
    git(filtered, "config", "filter.x.clean", "cat");
    expect(await gitLookProblem(filtered, "git status")).toContain("filter.x.clean");

    const converted = await repository({ "a.txt": "one\n" });
    git(converted, "config", "diff.y.textconv", "cat");
    expect(await gitLookProblem(converted, "git diff --stat")).toContain("diff.y.textconv");

    const hooked = await repository({ "a.txt": "one\n" });
    await mkdir(join(hooked, ".git", "hooks"), { recursive: true });
    await writeFile(join(hooked, ".git", "hooks", "post-index-change"), "#!/bin/sh\n");
    expect(await gitLookProblem(hooked, "git status")).toContain("post-index-change");

    // Nothing to say about other commands, or a repository as git makes it.
    expect(await gitLookProblem(filtered, "git commit -m x")).toBeNull();
    expect(await gitLookProblem(filtered, "ls")).toBeNull();
    expect(await gitLookProblem(await repository({ "a.txt": "one\n" }), "git log -p")).toBeNull();
  });
});

describe("diffs of files that hold secrets", () => {
  it("are left out of what a command prints", async () => {
    const cwd = await repository({ ".env": "TOKEN=old\n", "src/app.ts": "one\n", "certs/server.key": "KEY-ONE\n" });
    await writeFile(join(cwd, ".env"), "TOKEN=FAKE-NEW-SECRET\n");
    await writeFile(join(cwd, "src/app.ts"), "two\n");
    await writeFile(join(cwd, "certs/server.key"), "KEY-TWO\n");

    const { asked, replies } = await run(cwd, ["git diff", "git log -p"]);
    expect(asked).toEqual([]);
    const [diff, log] = replies as [string, string];
    expect(diff).toContain("[left out: the diff of .env, a file that holds secrets]");
    expect(diff).toContain("[left out: the diff of certs/server.key, a file that holds secrets]");
    expect(diff).toContain("+two");
    expect(diff).not.toMatch(/FAKE-NEW-SECRET|TOKEN=old|KEY-ONE|KEY-TWO/);
    // What was committed long ago is still a secret.
    expect(log).toContain("first");
    expect(log).toContain("+one");
    expect(log).not.toMatch(/TOKEN=old|KEY-ONE/);
  });

  it("are cut line by line, however the output is split", () => {
    const text = [
      "commit 1111111111111111111111111111111111111111",
      "    change things",
      "",
      "diff --git a/.env b/.env",
      "index 1..2 100644",
      "--- a/.env",
      "+++ b/.env",
      "@@ -1 +1 @@",
      "-TOKEN=old",
      "+TOKEN=new",
      "diff --git a/src/app.ts b/src/app.ts",
      "@@ -1 +1 @@",
      "+shown",
      'diff --git "a/my keys/id_rsa" "b/my keys/id_rsa"',
      "+PRIVATE",
      "commit 2222222222222222222222222222222222222222",
      "    older",
      "diff -ru one/.npmrc two/.npmrc",
      "+//registry/:_authToken=abc",
    ].join("\n");
    const isSecret = (name: string) => /(^|\/)(\.env|id_rsa"?|\.npmrc)$/.test(name);

    for (const size of [1, 7, 4096]) {
      const filter = new SecretDiffFilter(isSecret);
      let out = "";
      for (let i = 0; i < text.length; i += size) out += filter.push(text.slice(i, i + size));
      out += filter.end();
      expect(out).not.toMatch(/TOKEN|PRIVATE|authToken/);
      expect(out).toContain("+shown");
      expect(out).toContain("    older");
      expect(out.match(/\[left out: the diff of/g)).toHaveLength(3);
    }
  });

  it("end where the diff ends, so what a command prints afterwards is shown", () => {
    const filter = new SecretDiffFilter((name) => name === ".env");
    const text = [
      "diff --git a/.env b/.env",
      "index 1..2 100644",
      "--- a/.env",
      "+++ b/.env",
      "@@ -1,3 +1,3 @@",
      " KEEP=1",
      "", // a blank context line, as git prints it with diff.suppressBlankEmpty
      "-TOKEN=old",
      "+TOKEN=new",
      "\\ No newline at end of file",
      "> project@1.0.0 test",
      "+ 3 tests passed",
    ].join("\n");
    const out = filter.push(text) + filter.end();
    expect(out).toBe("[left out: the diff of .env, a file that holds secrets]\n> project@1.0.0 test\n+ 3 tests passed");

    const binary = new SecretDiffFilter((name) => name === "certs/server.key");
    const patch = ["diff --git a/certs/server.key b/certs/server.key", "GIT binary patch", "literal 12", "Tcmb2|=HPb00aE", "", "literal 0", "HcmV?d00001", "", "Done in 2 seconds"].join("\n");
    expect(binary.push(patch) + binary.end()).toBe("[left out: the diff of certs/server.key, a file that holds secrets]\nDone in 2 seconds");
  });

  it("leave ordinary output alone", () => {
    const filter = new SecretDiffFilter(() => true);
    const text = "the diff of two plans\r\ndifferent words\nno newline at the end";
    expect(filter.push(text) + filter.end()).toBe(text);
  });
});

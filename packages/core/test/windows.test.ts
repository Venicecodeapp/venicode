/**
 * Windows, checked from any machine: the shell is chosen by probing, and
 * paths are compared after their backslashes become slashes. CI also runs
 * the whole suite on windows-latest.
 */
import { describe, it, expect } from "vitest";
import { Charter, mentionsSecret } from "../src/charter.js";
import { findShell, describeShell } from "../src/tools/shell.js";
import { displayPath, toSlash } from "../src/tools/paths.js";

describe("choosing a shell", () => {
  it("is plain bash away from Windows", () => {
    const shell = findShell({ platform: "darwin" });
    expect(shell.kind).toBe("bash");
    expect(shell.args("ls")).toEqual(["-c", "ls"]);
  });

  it("uses Git for Windows' bash when it is installed", () => {
    const shell = findShell({
      platform: "win32",
      env: { ProgramFiles: "C:\\Program Files" },
      exists: (p) => p === "C:\\Program Files\\Git\\bin\\bash.exe",
    });
    expect(shell).toMatchObject({ kind: "bash", file: "C:\\Program Files\\Git\\bin\\bash.exe" });
  });

  it("finds a per-user Git install too", () => {
    const shell = findShell({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
      exists: (p) => p.startsWith("C:\\Users\\me\\AppData\\Local\\Programs\\Git"),
    });
    expect(shell.kind).toBe("bash");
  });

  it("falls back to PowerShell, and tells the model so", () => {
    const shell = findShell({ platform: "win32", env: {}, exists: () => false });
    expect(shell.kind).toBe("powershell");
    expect(shell.args("Get-ChildItem")).toContain("-NonInteractive");
    expect(describeShell(shell)).toMatch(/PowerShell/);
  });

  it("never picks WSL's bash, which sees a different filesystem", () => {
    const shell = findShell({
      platform: "win32",
      env: {},
      exists: (p) => p.toLowerCase() === "c:\\windows\\system32\\bash.exe",
    });
    expect(shell.kind).toBe("powershell");
  });
});

describe("Windows paths meet the same rules", () => {
  const c = new Charter();

  it("normalises backslashes for display and matching", () => {
    expect(toSlash("src\\config\\.env")).toBe("src/config/.env");
  });

  it("denies backslashed secrets and Windows credential stores", () => {
    expect(c.decide("read", "config\\.env.local")).toBe("deny");
    expect(c.decide("read", "C:\\Users\\me\\.ssh\\id_ed25519")).toBe("deny");
    expect(c.decide("read", "C:/Users/me/AppData/Roaming/GitHub CLI/hosts.yml")).toBe("deny");
    expect(c.decide("read", "C:\\Users\\me\\AppData\\Roaming\\Microsoft\\Credentials\\ABC")).toBe("deny");
  });

  it("still allows ordinary project files", () => {
    expect(c.decide("read", "src\\app.ts")).toBe("allow");
  });

  it("refuses shell commands that name a secret with backslashes", () => {
    for (const cmd of [
      "type C:\\Users\\me\\.ssh\\id_rsa",
      "Get-Content $env:USERPROFILE\\.aws\\credentials",
      "cmdkey /list",
      "Get-Content .env.local",
    ]) {
      expect(mentionsSecret(cmd), cmd).toBe(true);
    }
  });

  it("shows a path inside the project relative, and one outside absolute", () => {
    expect(displayPath("/work/app", "/work/app/src/a.ts")).toBe("src/a.ts");
    expect(displayPath("/work/app", "/work/other/a.ts")).toBe("/work/other/a.ts");
    // A file whose name merely starts with two dots is still inside.
    expect(displayPath("/work/app", "/work/app/..notes")).toBe("..notes");
  });
});

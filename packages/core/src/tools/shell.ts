import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 } from "node:path";

/**
 * The shell `bash` runs commands in.
 *
 * Everywhere but Windows that is bash. On Windows it is Git for Windows' bash
 * when it is installed — models write POSIX shell far more reliably than
 * PowerShell, and anyone with git on Windows has it — and PowerShell when it
 * is not. WSL's C:\Windows\System32\bash.exe is deliberately not used: it runs
 * in a Linux filesystem where the project's paths mean something else.
 */
export interface Shell {
  kind: "bash" | "powershell";
  file: string;
  args(command: string): string[];
}

export interface ShellProbe {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
}

const BASH: Shell = { kind: "bash", file: "bash", args: (c) => ["-c", c] };

export function findShell(probe: ShellProbe = {}): Shell {
  const platform = probe.platform ?? process.platform;
  if (platform !== "win32") return BASH;

  const env = probe.env ?? process.env;
  const exists = probe.exists ?? existsSync;
  const candidates = [
    win32.join(env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe"),
    win32.join(env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Git", "bin", "bash.exe"),
    env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe") : null,
  ];
  for (const file of candidates) {
    if (file && exists(file)) return { kind: "bash", file, args: (c) => ["-c", c] };
  }
  return {
    kind: "powershell",
    file: "powershell.exe",
    args: (c) => ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", c],
  };
}

let cached: Shell | null = null;

/** The shell for this machine, looked up once. */
export function currentShell(): Shell {
  cached ??= findShell();
  return cached;
}

/** How the system prompt names it, so the model writes the right syntax. */
export function describeShell(shell: Shell = currentShell()): string {
  return shell.kind === "bash" ? "bash" : "PowerShell (no bash on this machine: write PowerShell, not POSIX shell)";
}

/**
 * End a command and everything it started. On POSIX the command runs in its
 * own process group, so the group is killed. Windows has no groups;
 * `taskkill /T` walks the process tree instead.
 */
export function killTree(child: ChildProcess, platform: NodeJS.Platform = process.platform): void {
  if (child.pid === undefined) return;
  try {
    if (platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      process.kill(-child.pid, "SIGKILL");
    }
  } catch {
    child.kill("SIGKILL");
  }
}

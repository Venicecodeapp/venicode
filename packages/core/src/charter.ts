import { readFile } from "node:fs/promises";
import { join } from "node:path";
import picomatch from "picomatch";

export type Decision = "allow" | "ask" | "deny";

export interface CharterRule {
  tool: string;
  match: string;
  decision: Decision;
}

export interface CharterConfig {
  version: number;
  rules: CharterRule[];
  /** "tool:pattern" entries that no approval can override. */
  denyAlways: string[];
}

/**
 * Default charter.
 *
 * Reads are free, everything that changes the world asks first, and secrets
 * are unreadable at any privilege. A privacy tool that ships your .env to a
 * model has failed no matter how well the transport is encrypted.
 */
export const DEFAULT_CHARTER: CharterConfig = {
  version: 1,
  rules: [
    { tool: "read", match: "**", decision: "allow" },
    { tool: "glob", match: "**", decision: "allow" },
    { tool: "grep", match: "**", decision: "allow" },
    { tool: "bash", match: "git status*", decision: "allow" },
    { tool: "bash", match: "git diff*", decision: "allow" },
    { tool: "bash", match: "git log*", decision: "allow" },
    { tool: "bash", match: "ls*", decision: "allow" },
    { tool: "bash", match: "**", decision: "ask" },
    { tool: "write", match: "**", decision: "ask" },
    { tool: "edit", match: "**", decision: "ask" },
  ],
  denyAlways: [
    "read:**/.env", "read:**/.env.*", "read:**/*.pem", "read:**/*.key",
    "read:**/id_rsa*", "read:**/id_ed25519*", "read:**/.ssh/**",
    "read:**/.aws/credentials", "read:**/.npmrc", "read:**/.netrc",
    "grep:**/.env", "grep:**/.env.*", "grep:**/.ssh/**",
    "bash:*rm -rf /*", "bash:*curl*|*sh*", "bash:*wget*|*sh*",
    "bash:*cat*.env*", "bash:*cat*id_rsa*", "bash:*> /dev/sd*",
    "bash:*mkfs*", "bash:*dd if=*of=/dev/*",
  ],
};

export class Charter {
  private readonly sessionAllows = new Set<string>();

  constructor(readonly config: CharterConfig = DEFAULT_CHARTER) {}

  static async load(cwd: string): Promise<Charter> {
    try {
      const raw = await readFile(join(cwd, ".bauta", "charter.json"), "utf8");
      const parsed = JSON.parse(raw) as Partial<CharterConfig>;
      return new Charter({
        version: parsed.version ?? 1,
        rules: parsed.rules ?? DEFAULT_CHARTER.rules,
        // A project file may add hard denials but never remove the built-in ones.
        denyAlways: [...DEFAULT_CHARTER.denyAlways, ...(parsed.denyAlways ?? [])],
      });
    } catch {
      return new Charter();
    }
  }

  /**
   * `target` is the file path for file tools, or the whole command for bash.
   */
  decide(tool: string, target: string): Decision {
    if (this.isDeniedAlways(tool, target)) return "deny";
    if (this.sessionAllows.has(`${tool}:${target}`)) return "allow";

    let best: { score: number; decision: Decision } | null = null;
    for (const rule of this.config.rules) {
      if (rule.tool !== tool) continue;
      if (!matches(tool, rule.match, target)) continue;
      const score = specificity(rule.match);
      if (!best || score > best.score || (score === best.score && stricter(rule.decision, best.decision))) {
        best = { score, decision: rule.decision };
      }
    }
    // Unknown tools are not implicitly trusted.
    return best?.decision ?? "ask";
  }

  /** Hard denials exist so that "yes to everything" still cannot leak secrets. */
  isDeniedAlways(tool: string, target: string): boolean {
    for (const entry of this.config.denyAlways) {
      const idx = entry.indexOf(":");
      if (idx === -1) continue;
      const t = entry.slice(0, idx);
      const pattern = entry.slice(idx + 1);
      if (t !== tool) continue;
      if (matches(tool, pattern, target)) return true;
    }
    return false;
  }

  /** "allow this for the rest of the session" — never overrides denyAlways. */
  allowForSession(tool: string, target: string): void {
    if (this.isDeniedAlways(tool, target)) return;
    this.sessionAllows.add(`${tool}:${target}`);
  }
}

function matches(tool: string, pattern: string, target: string): boolean {
  // Shell commands are not paths: `/` carries no structure, so picomatch's
  // segment rules would make patterns like "*rm -rf /*" behave surprisingly.
  if (tool === "bash") return commandRegex(pattern).test(target);
  return picomatch(pattern, { dot: true })(target);
}

function commandRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, (ch) => (ch === "*" ? "\u0000" : `\\${ch}`));
  return new RegExp(`^${escaped.split("\u0000").join("[\\s\\S]*")}$`);
}

function specificity(pattern: string): number {
  return pattern.replace(/\*/g, "").length;
}

function stricter(a: Decision, b: Decision): boolean {
  const rank: Record<Decision, number> = { allow: 0, ask: 1, deny: 2 };
  return rank[a] > rank[b];
}

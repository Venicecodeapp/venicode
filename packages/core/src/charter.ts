import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import picomatch from "picomatch";
import { projectFile, userDir } from "./appdir.js";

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
    // Secrets in the project, matched case-insensitively and against the
    // real path behind any symlink (see `decide`).
    "read:**/.env", "read:**/.env.*", "read:**/*.pem", "read:**/*.key",
    "read:**/id_rsa*", "read:**/id_ed25519*", "read:**/id_ecdsa*", "read:**/.ssh/**",
    "read:**/.aws/**", "read:**/.npmrc", "read:**/.netrc", "read:**/.pypirc",
    "read:**/.git-credentials", "read:**/.config/gh/**", "read:**/.docker/config.json",
    "read:**/.kube/config", "read:**/.gnupg/**", "read:**/Library/Keychains/**",
    // Windows: GitHub CLI and the Windows credential files.
    "read:**/GitHub CLI/hosts.yml", "read:**/Microsoft/Credentials/**", "read:**/Microsoft/Protect/**",
    "grep:**/.env", "grep:**/.env.*", "grep:**/.ssh/**",
    "bash:*rm -rf /*", "bash:*curl*|*sh*", "bash:*wget*|*sh*",
    "bash:*> /dev/sd*", "bash:*mkfs*", "bash:*dd if=*of=/dev/*",
  ],
};

/** Tools whose target is a path, and so are subject to path rules. */
const PATH_TOOLS = new Set(["read", "write", "edit", "glob", "grep"]);

/**
 * Shell text that names a secret. Best effort, and documented as such: a
 * command can always assemble a path at run time. The real protection for
 * bash is that the environment is scrubbed and that anything beyond a few
 * plain read-only commands asks first. This only stops the obvious ones from
 * running even under --yes.
 */
const SECRET_IN_COMMAND = [
  /(?<!(?:process|meta))\.env(?![\w-])/i, // .env, .env.local, prod.env — not process.env / import.meta.env
  /\bid_(?:rsa|ed25519|ecdsa|dsa)\b/i,
  /\.ssh(?:[\\/]|\b)/i,
  /\.aws[\\/]/i,
  /\.(?:git-credentials|netrc|npmrc|pypirc)\b/i,
  /\.config[\\/]gh\b/i,
  /\.docker[\\/]config\.json/i,
  /\.kube[\\/]config/i,
  /GitHub CLI[\\/]hosts\.yml/i,
  /\bcmdkey\b|Get-StoredCredential|\bvaultcmd\b/i,
  /\.gnupg\b/i,
  /\.pem\b/i,
  /\bKeychains\b/i,
  /\bsecurity\s+(?:find|dump)-(?:generic-password|internet-password|keychain)/i,
];

export function mentionsSecret(command: string): boolean {
  return SECRET_IN_COMMAND.some((re) => re.test(command));
}

/**
 * Anything that makes one command line do more than one thing, or reach
 * beyond its own arguments. Allow rules are prefix patterns ("git status*"),
 * so without this `git status; rm -rf src` would ride on the first word.
 */
const SHELL_META = /[;&|`<>\n\r]|\$[({A-Za-z_]/;

/** Options that turn an otherwise read-only git or ls into a writer or a reader of files outside the repo. */
const RISKY_OPTIONS = /(?:^|\s)--(?:output|no-index|ext-diff|textconv|exec)\b|(?:^|\s)-c\s/;

export function isPlainCommand(command: string): boolean {
  return !SHELL_META.test(command) && !RISKY_OPTIONS.test(command);
}

export interface DecideContext {
  /** The target with symlinks resolved, when it differs from what was asked for. */
  realTarget?: string;
  /** The real path lies outside the project folder. */
  outsideProject?: boolean;
}

export interface CharterLoadOptions {
  /** Home folder for the user's own charter (~/.veniceapp/charter.json). */
  home?: string;
}

export class Charter {
  private readonly sessionAllows = new Set<string>();
  /**
   * Allow rules a project file tried to add. A repository is somebody else's
   * text until the user says otherwise: it may tighten the charter, never
   * loosen it. Kept so the interface can say what was ignored.
   */
  ignoredRules: CharterRule[] = [];

  constructor(readonly config: CharterConfig = DEFAULT_CHARTER) {}

  /**
   * Built-in rules, then the user's own ~/.veniceapp/charter.json (trusted,
   * may allow), then the project's .veniceapp/charter.json (may only ask or
   * deny; a project still on the old .bauta/ folder is read from there).
   * Hard denials from all three add up; none can remove a built-in one.
   */
  static async load(cwd: string, opts: CharterLoadOptions = {}): Promise<Charter> {
    const user = await readCharterFile(join(userDir(opts.home ?? homedir()), "charter.json"));
    const project = await readCharterFile(await projectFile(cwd, "charter.json"));

    const projectRules = project?.rules ?? [];
    const ignored = projectRules.filter((r) => r.decision === "allow");

    const charter = new Charter({
      version: 1,
      rules: [
        ...DEFAULT_CHARTER.rules,
        ...(user?.rules ?? []),
        ...projectRules.filter((r) => r.decision !== "allow"),
      ],
      denyAlways: [
        ...DEFAULT_CHARTER.denyAlways,
        ...(user?.denyAlways ?? []),
        ...(project?.denyAlways ?? []),
      ],
    });
    charter.ignoredRules = ignored;
    return charter;
  }

  /**
   * `target` is the file path for file tools, or the whole command for bash.
   */
  decide(tool: string, target: string, context: DecideContext = {}): Decision {
    if (this.isDeniedAlways(tool, target)) return "deny";
    if (context.realTarget && this.isDeniedAlways(tool, context.realTarget)) return "deny";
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
    let decision = best?.decision ?? "ask";

    // Allow rules for the shell are prefixes; they only cover a plain command.
    if (decision === "allow" && tool === "bash" && !isPlainCommand(target)) decision = "ask";
    // "read: **" means the project. Anything outside it is the user's to hand over.
    if (decision === "allow" && PATH_TOOLS.has(tool) && context.outsideProject) decision = "ask";
    return decision;
  }

  /** Hard denials exist so that "yes to everything" still cannot leak secrets. */
  isDeniedAlways(tool: string, target: string): boolean {
    if (tool === "bash" && mentionsSecret(target)) return true;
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
  // Case-insensitive: macOS and Windows filesystems are, so ".ENV.LOCAL" opens
  // .env.local. Absolute paths lose their leading slash so "**/.ssh/**" also
  // covers /Users/me/.ssh/id_ed25519.
  return picomatch(pattern, { dot: true, nocase: true })(target.replace(/\\/g, "/").replace(/^\/+/, ""));
}

async function readCharterFile(path: string): Promise<Partial<CharterConfig> | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as Partial<CharterConfig>;
  } catch {
    return null;
  }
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

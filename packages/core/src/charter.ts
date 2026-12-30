import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import picomatch from "picomatch";
import { projectFile, userDir } from "./appdir.js";
import { isPlainCommand, staysInProject } from "./command.js";
import { foldName, realPath } from "./tools/paths.js";

export { isPlainCommand };

export type Decision = "allow" | "ask" | "deny";

export interface CharterRule {
  tool: string;
  match: string;
  decision: Decision;
  /**
   * In the user's own charter: the one project folder it holds in. "Always"
   * saves this, because `pnpm test` agreed to in one project would otherwise
   * run whatever the next one calls its tests. Without it, every project.
   */
  project?: string;
  /** Whose rule it is. Rules without one count as built in. */
  source?: RuleSource;
}

export type RuleSource = "built-in" | "user" | "project";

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
    { tool: "todo", match: "**", decision: "allow" },
    // Reading or stopping a command the agent started itself; starting one is bash, and asks.
    { tool: "process", match: "*", decision: "allow" },
    { tool: "explore", match: "**", decision: "allow" },
    { tool: "fetch", match: "**", decision: "ask" },
    { tool: "search", match: "**", decision: "ask" },
    // Two rules each, because "git diff*" would also be "git difftool", which
    // runs any program it is given.
    { tool: "bash", match: "git status", decision: "allow" },
    { tool: "bash", match: "git status *", decision: "allow" },
    { tool: "bash", match: "git diff", decision: "allow" },
    { tool: "bash", match: "git diff *", decision: "allow" },
    { tool: "bash", match: "git log", decision: "allow" },
    { tool: "bash", match: "git log *", decision: "allow" },
    { tool: "bash", match: "ls", decision: "allow" },
    { tool: "bash", match: "ls *", decision: "allow" },
    { tool: "bash", match: "**", decision: "ask" },
    { tool: "write", match: "**", decision: "ask" },
    { tool: "edit", match: "**", decision: "ask" },
    { tool: "notebook", match: "**", decision: "ask" },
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
export const PATH_TOOLS: ReadonlySet<string> = new Set(["read", "write", "edit", "notebook", "glob", "grep"]);

/**
 * Shell text that names a secret. Best effort, and documented as such: a
 * command can always assemble a path at run time. The real protection for
 * bash is that the environment is scrubbed and that anything beyond a few
 * plain read-only commands asks first. This only stops the obvious ones from
 * running even under --yes.
 */
const SECRET_IN_COMMAND = [
  /(?<!(?:process|meta))\.env(?![\w-])/i, // .env, .env.local, prod.env — not process.env / import.meta.env
  /(?:^|[\s\/=<])\.(?:en?[*?[{]|\[e\]n)/i, // what the shell would turn into .env: .e*, .en?, .[e]nv. Not a bare .*, which any search may hold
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
  // Also with the quoting taken out: `cat .e"n"v` names .env too. And as the
  // disk would read it: a long s or a Kelvin sign opens the same file.
  const bare = command.replace(/["'\\]/g, "");
  const forms = [command, bare, foldName(command), foldName(bare)];
  return SECRET_IN_COMMAND.some((re) => forms.some((form) => re.test(form)));
}

export interface DecideContext {
  /** The target with symlinks resolved, when it differs from what was asked for. */
  realTarget?: string;
  /** The real path lies outside the project folder. */
  outsideProject?: boolean;
  /** Why a command that usually only looks would do more here. It asks, whoever allowed it. */
  unsafeLook?: string;
}

export interface CharterLoadOptions {
  /** Home folder for the user's own charter (~/.venicode/charter.json). */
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
  /** The project folder this charter was loaded for, as the disk names it. */
  private project: string | null = null;

  readonly config: CharterConfig;

  constructor(config: CharterConfig = DEFAULT_CHARTER) {
    // A copy: a rule saved later must not end up in the defaults.
    this.config = { ...config, rules: [...config.rules], denyAlways: [...config.denyAlways] };
  }

  /**
   * Built-in rules, then the user's own ~/.venicode/charter.json (trusted,
   * may allow), then the project's .venicode/charter.json (may only ask or
   * deny; a project still on the old .bauta/ folder is read from there).
   * Hard denials from all three add up; none can remove a built-in one.
   *
   * A file that cannot be understood stops the run. Skipping it would drop
   * whatever it forbids without anyone noticing.
   */
  static async load(cwd: string, opts: CharterLoadOptions = {}): Promise<Charter> {
    const here = realPath(resolve(cwd));
    const user = await readCharterFile(join(userDir(opts.home ?? homedir()), "charter.json"));
    const project = await readCharterFile(await projectFile(cwd, "charter.json"));

    const from = (rules: CharterRule[] | undefined, source: RuleSource): CharterRule[] =>
      (rules ?? []).map(({ tool, match, decision }) => ({ tool, match, decision, source }));
    const projectRules = from(project?.rules, "project");
    const ignored = projectRules.filter((r) => r.decision === "allow");

    const charter = new Charter({
      version: 1,
      rules: [
        ...from(DEFAULT_CHARTER.rules, "built-in"),
        ...from(user?.rules?.filter((rule) => rule.project === undefined || rule.project === here), "user"),
        ...projectRules.filter((r) => r.decision !== "allow"),
      ],
      denyAlways: [
        ...DEFAULT_CHARTER.denyAlways,
        ...(user?.denyAlways ?? []),
        ...(project?.denyAlways ?? []),
      ],
    });
    charter.ignoredRules = ignored;
    charter.project = here;
    return charter;
  }

  /**
   * `target` is the file path for file tools, or the whole command for bash.
   */
  decide(tool: string, target: string, context: DecideContext = {}): Decision {
    if (this.isDeniedAlways(tool, target)) return "deny";
    if (context.realTarget && this.isDeniedAlways(tool, context.realTarget)) return "deny";
    if (this.sessionAllows.has(`${tool}:${target}`)) return "allow";

    // The user's own rules replace the built-in ones; within each, the most
    // specific rule wins. Unknown tools are not implicitly trusted.
    const rule = this.best("user", tool, target) ?? this.best("built-in", tool, target);
    let decision = rule?.decision ?? "ask";

    if (decision === "allow" && tool === "bash") {
      // An allow rule for the shell covers one plain command, never a chain.
      // The built-in ones also stop at the edge of the project.
      const builtIn = (rule?.source ?? "built-in") === "built-in";
      if (!isPlainCommand(target) || (builtIn && !staysInProject(target))) decision = "ask";
      if (context.unsafeLook) decision = "ask";
    }
    // "read: **" means the project. Anything outside it is the user's to hand over.
    if (decision === "allow" && PATH_TOOLS.has(tool) && context.outsideProject) decision = "ask";

    // The project speaks last and can only be stricter: neither a built-in
    // rule nor one of the user's may be weakened by a file in the repository.
    const project = this.best("project", tool, target);
    if (project && stricter(project.decision, decision)) decision = project.decision;
    return decision;
  }

  /** A command the built-in rules let run unasked: it looks and changes nothing. */
  onlyLooks(command: string): boolean {
    return this.best("built-in", "bash", command)?.decision === "allow" && isPlainCommand(command) && staysInProject(command);
  }

  /** One side's rules in the order they are tried, for showing them. */
  rulesFrom(source: RuleSource): CharterRule[] {
    return this.config.rules
      .filter((rule) => (rule.source ?? "built-in") === source)
      .sort((a, b) => specificity(b.match) - specificity(a.match));
  }

  private best(source: RuleSource, tool: string, target: string): CharterRule | null {
    let best: CharterRule | null = null;
    for (const rule of this.config.rules) {
      if ((rule.source ?? "built-in") !== source || rule.tool !== tool) continue;
      if (!matches(tool, rule.match, target)) continue;
      const lead = best ? specificity(rule.match) - specificity(best.match) : 1;
      if (!best || lead > 0 || (lead === 0 && stricter(rule.decision, best.decision))) best = rule;
    }
    return best;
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

  /**
   * "Allow this from now on": the same as for the session, and written to the
   * user's own charter so the next session knows it too. Only this exact
   * target is saved, never a pattern, and only for this project. Returns why it could not be saved, in
   * which case it still holds for the session.
   */
  async allowAlways(tool: string, target: string, opts: CharterLoadOptions = {}): Promise<string | null> {
    if (this.isDeniedAlways(tool, target)) return "It is one of the things that are never allowed.";
    this.allowForSession(tool, target);
    if (!target) return "There is nothing to name in a rule.";
    const project = this.project;
    if (project === null) return "There is no project to save it for.";
    if (tool === "bash" && !isPlainCommand(target)) return "A saved rule covers one plain command, and this is more than one.";
    if (PATH_TOOLS.has(tool) ? /[*?[\]{}()!]/.test(target) : target.includes("*")) {
      return "It contains characters that a rule reads as a pattern.";
    }
    const path = join(userDir(opts.home ?? homedir()), "charter.json");
    let file: Partial<CharterConfig> | null;
    try {
      file = await readCharterFile(path);
    } catch (err) {
      return (err as Error).message;
    }
    const rules = [...(file?.rules ?? [])];
    if (!rules.some((r) => r.tool === tool && r.match === target && r.decision === "allow" && (r.project === undefined || r.project === project))) {
      rules.push({ tool, match: target, decision: "allow", project });
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, `${JSON.stringify({ ...file, rules, denyAlways: file?.denyAlways ?? [] }, null, 2)}\n`, "utf8");
      } catch (err) {
        return `${path} could not be written (${(err as Error).message}).`;
      }
    }
    if (!this.config.rules.some((r) => r.source === "user" && r.tool === tool && r.match === target)) {
      this.config.rules.push({ tool, match: target, decision: "allow", source: "user" });
    }
    return null;
  }

  /** "allow this for the rest of the session" — never overrides denyAlways. */
  allowForSession(tool: string, target: string): void {
    if (this.isDeniedAlways(tool, target)) return;
    this.sessionAllows.add(`${tool}:${target}`);
  }
}

function matches(tool: string, pattern: string, target: string): boolean {
  // Commands and the arguments of an MCP tool are not paths: `/` carries no
  // structure there, so picomatch's segment rules would surprise.
  if (!PATH_TOOLS.has(tool)) return commandRegex(pattern).test(target);
  // A search with no folder named has an empty target: the project itself.
  if (pattern === "**") return true;
  // Case-insensitive: macOS and Windows filesystems are, so ".ENV.LOCAL" opens
  // .env.local, and so does a look-alike letter the disk folds to the same
  // name. Absolute paths lose their leading slash so "**/.ssh/**" also covers
  // /Users/me/.ssh/id_ed25519.
  const name = target.replace(/\\/g, "/").replace(/^\/+/, "");
  const is = pathMatcher(pattern);
  return is(name) || is(foldName(name));
}

/** Compiled once each: a search asks about every file it passes. */
const matchers = new Map<string, (name: string) => boolean>();

function pathMatcher(pattern: string): (name: string) => boolean {
  let is = matchers.get(pattern);
  if (!is) {
    is = picomatch(pattern, { dot: true, nocase: true });
    matchers.set(pattern, is);
  }
  return is;
}

/** A charter file that exists but cannot be used. */
export class CharterError extends Error {
  override readonly name = "CharterError";
  constructor(readonly path: string, problem: string) {
    super(`${path}: ${problem} Nothing runs until this is fixed, because the rules in it would be ignored.`);
  }
}

async function readCharterFile(path: string): Promise<Partial<CharterConfig> | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new CharterError(path, `could not be read (${(err as Error).message}).`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, "")); // Notepad may add a byte order mark
  } catch (err) {
    throw new CharterError(path, `is not valid JSON (${(err as Error).message.replace(/\s+/g, " ")}).`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CharterError(path, 'must be an object with "rules" and "denyAlways".');
  }

  const { rules = [], denyAlways = [] } = parsed as { rules?: unknown; denyAlways?: unknown };
  if (!Array.isArray(rules)) throw new CharterError(path, '"rules" must be a list.');
  rules.forEach((rule: unknown, i) => {
    const r = (rule ?? {}) as Partial<CharterRule>;
    if (r.project !== undefined && typeof r.project !== "string") {
      throw new CharterError(path, `rule ${i + 1}: "project" must be the path of a folder.`);
    }
    if (typeof r.tool !== "string" || typeof r.match !== "string" || !isDecision(r.decision)) {
      throw new CharterError(path, `rule ${i + 1} needs "tool", "match" and a "decision" of allow, ask or deny.`);
    }
  });
  if (!Array.isArray(denyAlways)) throw new CharterError(path, '"denyAlways" must be a list.');
  denyAlways.forEach((entry: unknown, i) => {
    if (typeof entry !== "string" || !/^[^:]+:./.test(entry)) {
      throw new CharterError(path, `"denyAlways" entry ${i + 1} must look like "read:secrets/**".`);
    }
  });
  return { rules: rules as CharterRule[], denyAlways: denyAlways as string[] };
}

function isDecision(value: unknown): value is Decision {
  return value === "allow" || value === "ask" || value === "deny";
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

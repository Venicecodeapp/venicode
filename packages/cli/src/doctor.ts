import { access, constants, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  Charter,
  currentShell,
  git,
  hasServers,
  isProjectTrusted,
  readMcpConfig,
  projectFile,
  readPromissione,
} from "@venicode/core";
import { VeniceClient, VeniceHttpError, noModelMessage, pickCodingModel, type ModelInfo, type PrivacyTier } from "@venicode/venice";
import { loadApiKey } from "./env.js";
import { bold, dim, green, red, yellow } from "./ui.js";
import { dollars } from "./tui/render.js";
import { window as windowSize } from "./models.js";

/** `warn` is worth a look; `fail` means a task would not run. */
export interface Check {
  name: string;
  state: "ok" | "warn" | "fail";
  text: string;
  /** What to do about it. */
  fix?: string;
}

export interface DoctorOptions {
  cwd: string;
  tier: PrivacyTier;
  /** The model the user asked for; the usual pick when they did not. */
  model?: string;
  /** For tests. */
  node?: string;
  client?: (apiKey: string) => VeniceClient;
  key?: string | null;
}

const ok = (name: string, text: string): Check => ({ name, state: "ok", text });
const warn = (name: string, text: string, fix?: string): Check => ({ name, state: "warn", text, ...(fix ? { fix } : {}) });
const fail = (name: string, text: string, fix?: string): Check => ({ name, state: "fail", text, ...(fix ? { fix } : {}) });

/**
 * Look at everything a task needs before it is asked for one: the first run
 * should not be where a missing key or a typo in a rules file is found out.
 * It reads the project's settings, asks Venice for its list and whether the
 * key works, and sends nothing of the project.
 */
export async function examine(opts: DoctorOptions): Promise<Check[]> {
  const { cwd, tier } = opts;
  const checks: Check[] = [];

  const node = opts.node ?? process.versions.node;
  checks.push(
    Number(node.split(".")[0]) >= 22
      ? ok("Node.js", node)
      : fail("Node.js", `${node} is too old`, "venicode needs Node.js 22 or newer: https://nodejs.org"),
  );

  let folder = true;
  try {
    await access(cwd, constants.R_OK | constants.W_OK);
    checks.push(
      resolve(cwd) === resolve(homedir())
        ? warn("Folder", "this is your home folder", "Start venicode inside the project you want to work on.")
        : ok("Folder", "can be read and written"),
    );
  } catch {
    folder = false;
    checks.push(fail("Folder", `${cwd} cannot be read and written`, "Sessions and the copies for undo are kept in .venicode/ in the project."));
  }

  const repo = await git(["rev-parse", "--is-inside-work-tree"], cwd).then(() => true, () => false);
  const hasGit = repo || (await git(["--version"], cwd).then(() => true, () => false));
  checks.push(
    !hasGit
      ? warn("Git", "not found", "Without git, searches cannot leave out what .gitignore leaves out.")
      : repo
        ? ok("Git", "this folder is a repository")
        : ok("Git", "installed; this folder is not a repository"),
  );

  const shell = currentShell();
  checks.push(
    shell.kind === "bash"
      ? ok("Shell", shell.file)
      : warn("Shell", "PowerShell, because Git for Windows was not found", "Models write bash more reliably. Git for Windows brings it: https://git-scm.com/download/win"),
  );

  if (folder) {
    checks.push(
      (await readPromissione(cwd).catch(() => null))
        ? ok("Instructions", "the project has a file of instructions")
        : ok("Instructions", "none yet; /init in a session writes VENICODE.md"),
    );

    try {
      const charter = await Charter.load(cwd);
      const mine = charter.rulesFrom("user").length;
      const theirs = charter.rulesFrom("project").length;
      const said = `${mine} of your own, ${theirs} of this project's, ${charter.config.denyAlways.length} hard denials`;
      checks.push(
        charter.ignoredRules.length > 0
          ? warn("Rules", `${said}; ${charter.ignoredRules.length} allow rule(s) of the project are ignored`, "A project can only tighten the rules. Put what you trust in ~/.venicode/charter.json.")
          : ok("Rules", said),
      );
    } catch (err) {
      checks.push(fail("Rules", (err as Error).message));
    }

    checks.push(...(await mcpCheck(cwd)));
  }

  const key = opts.key !== undefined ? opts.key : await loadApiKey(cwd);
  if (!key) {
    checks.push(fail("API key", "none found", "Set VENICE_API_KEY, or put VENICE_API_KEY=… in .env.local in the project. Get one at https://venice.ai/settings/api"));
  } else if (!process.env.VENICE_API_KEY && repo && !(await git(["check-ignore", "-q", ".env.local"], cwd).then(() => true, () => false))) {
    checks.push(warn("API key", "found in .env.local, which git does not ignore", "Add .env.local to .gitignore, or the key goes out with your next commit."));
  } else {
    checks.push(ok("API key", process.env.VENICE_API_KEY ? "found in the environment" : "found in .env.local"));
  }

  const client = opts.client?.(key ?? "") ?? new VeniceClient({ apiKey: key ?? "", tier, retry: { retries: 0 } });
  let models: Map<string, ModelInfo> | null = null;
  try {
    models = await client.models();
    checks.push(ok("Venice", `answers; ${models.size} models listed`));
  } catch (err) {
    checks.push(fail("Venice", `could not be reached: ${(err as Error).message}`, "Check the network connection, and a proxy or firewall if there is one."));
  }

  if (key && models) {
    try {
      const { balanceUsd, balanceDiem } = await client.checkKey();
      const diem = balanceDiem === undefined ? "" : `, DIEM ${balanceDiem.toFixed(2)}`;
      checks.push(ok("Account", balanceUsd === null ? `the key works${diem}` : `the key works; balance ${dollars(balanceUsd)}${diem}`));
    } catch (err) {
      checks.push(
        err instanceof VeniceHttpError && err.isAuth
          ? fail("Account", "Venice rejected the key", "Copy it again from https://venice.ai/settings/api; it may have been revoked.")
          : fail("Account", (err as Error).message),
      );
    }
  }

  if (models) {
    const id = opts.model ?? pickCodingModel(models, tier)?.id;
    if (!id) {
      checks.push(fail("Model", noModelMessage(tier), "Pick another tier with --privacy, or a model with --model; venicode --models lists them."));
    } else {
      try {
        const info = await client.verifyTier(id);
        const window = info.contextLength ? `, ${windowSize(info.contextLength)} window` : "";
        const price = info.price ? `, $${info.price.input} in / $${info.price.output} out per million tokens` : "";
        checks.push(ok("Model", `${id} at "${tier}"${window}${price}`));
      } catch (err) {
        checks.push(fail("Model", (err as Error).message, "venicode --models lists the models for each tier."));
      }
    }
  }

  return checks;
}

async function mcpCheck(cwd: string): Promise<Check[]> {
  try {
    await readFile(await projectFile(cwd, "mcp.json"), "utf8");
  } catch {
    return [];
  }
  const { config, problems } = await readMcpConfig(cwd);
  if (!hasServers(config)) {
    return [fail("MCP servers", `.venicode/mcp.json: ${problems.join("; ") || "it names no server"}`, 'Each server needs a "command" under "servers".')];
  }
  const count = Object.keys(config.servers).length;
  return [
    ...problems.map((problem) => warn("MCP servers", `.venicode/mcp.json: ${problem}`)),
    (await isProjectTrusted(cwd, config))
      ? ok("MCP servers", `${count}, which you have agreed to start`)
      : warn("MCP servers", `${count}, not started yet`, "The next session here asks whether to start them."),
  ];
}

/** The checks as a list, and one line that says whether a task would run. */
export function describeChecks(checks: Check[], version: string, cwd: string): string {
  const mark = { ok: green("✓"), warn: yellow("!"), fail: red("✗") };
  const width = Math.max(...checks.map((c) => c.name.length)) + 2;
  const lines = [`${bold("venicode")} ${version} ${dim(`· ${cwd}`)}`, ""];
  for (const check of checks) {
    lines.push(`  ${mark[check.state]} ${check.name.padEnd(width)}${check.text}`);
    if (check.fix) lines.push(`    ${" ".repeat(width)}${dim(check.fix)}`);
  }
  const failed = checks.filter((c) => c.state === "fail").length;
  const warned = checks.filter((c) => c.state === "warn").length;
  lines.push(
    "",
    failed > 0
      ? red(`${failed} ${failed === 1 ? "thing stands" : "things stand"} in the way.`)
      : warned > 0
        ? `Ready. ${warned} ${warned === 1 ? "thing is" : "things are"} worth a look.`
        : green("Ready."),
  );
  return lines.join("\n");
}

import { createInterface } from "node:readline/promises";
import type { ApprovalRequest, Preview } from "@veniceapp/core";
import { bold, dim, yellow, green, red } from "./ui.js";

/**
 * unmask: the agent shows its face before it acts.
 * Nothing that changes the world runs without passing through here.
 */
export interface ApproverOptions {
  autoYes: boolean;
  /**
   * Nobody is at the keyboard — output is a pipe or a log.
   *
   * The demo passes this so it can still show what an approval looks like and
   * then carry on; a real run must not, because approving on nobody's behalf is
   * the one thing this function exists to prevent.
   */
  assume?: "yes";
}

export function makeApprover(opts: ApproverOptions): (req: ApprovalRequest) => Promise<boolean> {
  const sessionAllowed = new Set<string>();

  return async (req) => {
    if (opts.autoYes) return true;
    const key = `${req.tool}:${req.target}`;
    if (sessionAllowed.has(key)) return true;

    process.stdout.write(`\n\n${yellow("unmask")} ${bold(req.preview.title)}${stats(req.preview)}\n`);
    process.stdout.write(`${renderPreview(req.preview)}\n`);

    if (!process.stdin.isTTY) {
      // Reading a closed stdin would hang the run with a prompt nobody can
      // answer, which looks like the agent froze. Decide here instead.
      if (opts.assume === "yes") {
        process.stdout.write(dim("[y]es / [n]o / [a]lways this session: y (no terminal)\n"));
        return true;
      }
      process.stdout.write(
        `${dim("[y]es / [n]o / [a]lways this session: ")}${yellow("refused — no terminal to ask at")}\n` +
          `${dim("Pass --yes to approve non-interactively.")}\n`,
      );
      return false;
    }

    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = (await rl.question(dim("[y]es / [n]o / [a]lways this session: ")))
        .trim()
        .toLowerCase();
      if (answer === "a" || answer === "always") {
        sessionAllowed.add(key);
        return true;
      }
      return answer === "y" || answer === "yes" || answer === "";
    } finally {
      rl.close();
    }
  };
}

function stats(preview: Preview): string {
  const { added, removed } = preview.stats;
  if (added === 0 && removed === 0) return "";
  return dim(`  ${green(`+${added}`)} ${red(`-${removed}`)}`);
}

export function renderPreview(preview: Preview): string {
  if (preview.diff.length === 0) {
    return preview.body
      .split("\n")
      .map((l) => `  ${dim(l)}`)
      .join("\n");
  }
  return preview.diff
    .map((line) => {
      switch (line.kind) {
        case "add": return green(`  +${line.text}`);
        case "del": return red(`  -${line.text}`);
        case "hunk": return dim(`  ${line.text}`);
        case "meta": return dim(`  ${line.text}`);
        default: return dim(`   ${line.text}`);
      }
    })
    .join("\n");
}

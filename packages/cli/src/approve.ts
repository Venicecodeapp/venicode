import { createInterface } from "node:readline";
import { visible, type ApprovalRequest, type Preview } from "@venicode/core";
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
  /** Where the answer is typed and the question printed; the process's own unless a test says otherwise. */
  input?: NodeJS.ReadStream;
  output?: NodeJS.WritableStream;
}

/** Says what can be typed, and that nothing is taken for granted. */
const CHOICES = "[y]es / [n]o / [a]lways this session (type one, there is no default): ";
/** How often the question is put before silence counts as no. */
const TRIES = 3;
/** Long enough for everything typed ahead to be handed over, far too short to read a question in. */
const DRAIN_MS = 50;

export function makeApprover(opts: ApproverOptions): (req: ApprovalRequest) => Promise<boolean> {
  const sessionAllowed = new Set<string>();

  return async (req) => {
    if (opts.autoYes) return true;
    const key = `${req.tool}:${req.target}`;
    if (sessionAllowed.has(key)) return true;

    const input = opts.input ?? process.stdin;
    const output = opts.output ?? process.stdout;
    // The preview comes clean from core. It is cleaned here once more all the
    // same: this is the last stop before the terminal, and doing it twice changes nothing.
    output.write(`\n\n${yellow("unmask")} ${bold(visible(req.preview.title))}${stats(req.preview)}\n`);
    output.write(`${renderPreview(req.preview)}\n`);

    if (!input.isTTY) {
      // Reading a closed stdin would hang the run with a prompt nobody can
      // answer, which looks like the agent froze. Decide here instead.
      if (opts.assume === "yes") {
        output.write(dim("[y]es / [n]o / [a]lways this session: y (no terminal)\n"));
        return true;
      }
      output.write(
        `${dim("[y]es / [n]o / [a]lways this session: ")}${yellow("refused — no terminal to ask at")}\n` +
          `${dim("Pass --yes to approve non-interactively.")}\n`,
      );
      return false;
    }

    // Only something typed with the question on screen answers it. An empty
    // line is not an answer either: Enter is what people press while they
    // wait, and it must not be what lets a command run.
    for (let attempt = 1; attempt <= TRIES; attempt++) {
      await discardTypedAhead(input);
      const typed = await question(input, output, dim(CHOICES));
      if (typed === null) break;
      const answer = parseAnswer(typed);
      if (answer === "always") sessionAllowed.add(key);
      if (answer !== null) return answer !== "no";
      if (attempt < TRIES) output.write(`${dim("That is not an answer. Type y, n or a, then Enter.")}\n`);
    }
    output.write(`${yellow("Refused: there was no answer.")}\n`);
    return false;
  };
}

/** What a typed line says; null when it says nothing, an empty line included. */
export function parseAnswer(typed: string): "yes" | "no" | "always" | null {
  switch (typed.trim().toLowerCase()) {
    case "y":
    case "yes":
      return "yes";
    case "a":
    case "always":
      return "always";
    case "n":
    case "no":
      return "no";
    default:
      return null;
  }
}

/**
 * Throw away whatever was typed before the question was on screen.
 *
 * Keys pressed while the model was thinking wait in the terminal, and the
 * first read would take them for the answer to a question their author never
 * saw. Raw mode hands over a half-typed line as well as finished ones.
 */
async function discardTypedAhead(input: NodeJS.ReadStream): Promise<void> {
  const raw = typeof input.setRawMode === "function";
  const drop = (): void => {};
  if (raw) input.setRawMode(true);
  input.on("data", drop);
  input.resume();
  await new Promise((resolve) => setTimeout(resolve, DRAIN_MS));
  input.pause();
  input.off("data", drop);
  if (raw) input.setRawMode(false);
}

/** One typed line. Null when there will be none: the input ended, or Ctrl-C was pressed. */
function question(input: NodeJS.ReadStream, output: NodeJS.WritableStream, prompt: string): Promise<string | null> {
  return new Promise((resolve) => {
    const rl = createInterface({ input, output });
    let settled = false;
    const settle = (answer: string | null): void => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve(answer);
    };
    // While it asks, readline has the terminal and Ctrl-C comes to it as a
    // key. It refuses this question, and stops the task as it does anywhere else.
    rl.on("SIGINT", () => {
      settle(null);
      process.emit("SIGINT");
    });
    rl.on("close", () => settle(null));
    rl.question(prompt, settle);
  });
}

function stats(preview: Preview): string {
  const { added, removed } = preview.stats;
  if (added === 0 && removed === 0) return "";
  return dim(`  ${green(`+${added}`)} ${red(`-${removed}`)}`);
}

export function renderPreview(preview: Preview): string {
  if (preview.diff.length === 0) {
    return visible(preview.body)
      .split("\n")
      .map((l) => `  ${dim(l)}`)
      .join("\n");
  }
  return preview.diff
    .map((line) => {
      const text = visible(line.text);
      switch (line.kind) {
        case "add": return green(`  +${text}`);
        case "del": return red(`  -${text}`);
        case "hunk": return dim(`  ${text}`);
        case "meta": return dim(`  ${text}`);
        default: return dim(`   ${text}`);
      }
    })
    .join("\n");
}

import { currentShell, type Shell } from "./tools/shell.js";

/**
 * Reading a shell command well enough to say "this is one plain command".
 *
 * An allow rule such as `git diff *` is a statement about text, and a shell
 * is not text: `git diff --outp"ut"=x` and `git diff --{output=x,stat}` both
 * write a file while containing no `--output`. So the command is split into
 * the words the shell would really pass on, and anything the shell would
 * expand, chain or redirect makes it not plain. When in doubt the answer is
 * "not plain", which only means the user is asked.
 */
export interface PlainCommand {
  /** The words as the program receives them, quotes and escapes resolved. */
  args: string[];
  /** An unquoted * ? or [ — the shell turns these into file names. */
  globs: boolean;
}

export function readCommand(command: string, shell: Shell["kind"] = currentShell().kind): PlainCommand | null {
  // Newlines chain commands; other odd spaces separate words in PowerShell only.
  if (/[^\S \t]/.test(command)) return null;
  // PowerShell accepts typographic quotes as quotes.
  if (shell === "powershell" && /[\u2018-\u201F]/.test(command)) return null;

  const args: string[] = [];
  let word: string | null = null;
  let quote: "'" | '"' | null = null;
  let globs = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;

    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
      continue;
    }
    if (ch === "$" || ch === "`") return null; // expands even inside double quotes

    if (ch === "\\" && shell === "bash") {
      const next = command[++i];
      if (next === undefined) return null;
      // Inside double quotes a backslash only escapes these; elsewhere it stays.
      word = (word ?? "") + (quote === '"' && !'"\\$`'.includes(next) ? `\\${next}` : next);
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else word += ch;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      word ??= "";
    } else if (ch === " " || ch === "\t") {
      if (word !== null) args.push(word);
      word = null;
    } else if (";&|<>(){}".includes(ch)) {
      return null;
    } else {
      if ("*?[".includes(ch)) globs = true;
      word = (word ?? "") + ch;
    }
  }
  if (quote !== null) return null;
  if (word !== null) args.push(word);
  return args.length > 0 ? { args, globs } : null;
}

/** Options that make an otherwise read-only command write a file, run a program or read outside the repository. */
const RISKY_OPTION = /^--(?:output|no-index|ext-diff|textconv|exec|extcmd)/;

/** One command, doing no more than its words say. The only thing an allow rule may cover. */
export function isPlainCommand(command: string, shell?: Shell["kind"]): boolean {
  const parsed = readCommand(command, shell);
  if (!parsed) return false;
  const { args, globs } = parsed;
  if (args.some((a) => RISKY_OPTION.test(a))) return false;

  if (args[0] === "git") {
    // Before the subcommand sit the options that redefine it: -c, -C, --exec-path.
    if (args[1]?.startsWith("-")) return false;
    // `git diff *` in a folder holding a file named "--output=src/app.ts".
    if (globs) return false;
  } else if (args.includes("-c")) {
    return false; // python -c, sh -c: the program is in the argument
  }
  return true;
}

/**
 * No word points outside the project folder. `git diff /dev/null ~/notes.txt`
 * prints a file from anywhere on the disk, so the built-in allow rules stop
 * at the project's edge just as `read` does.
 */
export function staysInProject(command: string, shell: Shell["kind"] = currentShell().kind): boolean {
  const parsed = readCommand(command, shell);
  if (!parsed) return false;
  // PowerShell reaches the registry, the environment and other disks as `name:`.
  const isDrive = (arg: string): boolean => shell === "powershell" && /^\w+:/.test(arg);
  return parsed.args.slice(1).every((arg) => !isDrive(arg) &&
    // --option=/path, a:/path and one,/two carry a path after the separator.
    [arg, ...arg.split(/[=,:]/)].every((part) => !/^[~\\/]/.test(part) && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(part)),
  );
}

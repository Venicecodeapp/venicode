import { readFile } from "node:fs/promises";
import { createContext, Script, type Context } from "node:vm";
import picomatch from "picomatch";
import { z } from "zod";
import { defineTool, ToolError } from "./types.js";
import { displayPath, resolvePath } from "./paths.js";
import { filesAt, IGNORING } from "./walk.js";

const MAX_MATCHES = 200;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LINE_CHARS = 300;
/** All the time one search may spend matching, however many files it reads. */
const MATCHING_MS = 5_000;

/**
 * Matching with a deadline.
 *
 * The pattern comes from the model, and a pattern such as `(a+)+$` can take
 * longer than the age of the universe on one line of forty letters. Matching
 * runs on the only thread there is, so without a limit that is the whole app
 * frozen, Ctrl-C included. A script in a context of its own is the one way
 * Node offers to stop a regular expression that is already running.
 */
class Matcher {
  private readonly context: Context;
  private readonly script = new Script("(() => { const hits = []; for (let i = 0; i < lines.length && hits.length < most; i++) if (re.test(lines[i])) hits.push(i); return hits; })()");
  private left = MATCHING_MS;

  constructor(pattern: string, flags: string) {
    this.context = createContext({ pattern, flags, lines: [], most: 0 });
    // Compiled inside, so the expression belongs to the context that is timed.
    new Script("re = new RegExp(pattern, flags)").runInContext(this.context);
  }

  /** Indexes of the lines that match, at most `most` of them. */
  hits(lines: string[], most: number): number[] {
    if (this.left <= 0) throw new TooSlow();
    const started = Date.now();
    this.context.lines = lines;
    this.context.most = most;
    try {
      return [...(this.script.runInContext(this.context, { timeout: Math.max(1, this.left) }) as number[])];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") throw new TooSlow();
      throw err;
    } finally {
      this.left -= Date.now() - started;
    }
  }
}

class TooSlow extends ToolError {
  constructor() {
    super(
      `The pattern took more than ${MATCHING_MS / 1000} seconds to match, so the search was stopped`,
      "Simplify it. A repeat inside a repeat, such as (a+)+ or (.*)*, is the usual cause; search for a plain word and narrow down from there.",
    );
  }
}

export const grepTool = defineTool({
  name: "grep",
  description:
    "Search file contents, line by line, with a JavaScript regular expression. " +
    "Returns matching lines as file:line: text. Set context to see the lines around each match.",
  mutates: false,
  schema: z.object({
    pattern: z.string().describe("Regular expression"),
    path: z.string().optional().describe("File or directory to search; defaults to the working directory"),
    glob: z.string().optional().describe("Only search files matching this glob, e.g. *.ts or src/**/*.ts"),
    ignore_case: z.boolean().optional(),
    context: z.number().int().min(0).max(20).optional().describe("Lines to show before and after each match"),
    files_only: z.boolean().optional().describe("List matching file paths instead of lines"),
  }),
  async execute({ pattern, path, glob, ignore_case, context = 0, files_only }, ctx) {
    let matcher: Matcher;
    try {
      matcher = new Matcher(pattern, ignore_case ? "i" : "");
    } catch (err) {
      throw new ToolError(
        `Invalid regular expression: ${(err as Error).message}`,
        "This is JavaScript syntax: escape literal ( ) [ ] { } . * + ?, and use ignore_case instead of (?i).",
      );
    }

    const root = path ? resolvePath(ctx.cwd, path) : ctx.cwd;
    const { entries: all, single, ignoring } = await filesAt(root, path ?? ".");
    if (single && ctx.isSecret?.(root)) throw new ToolError(`${path} holds secrets, so it is not searched`);
    // A glob with no folder in it means files of that name in any folder.
    const matchFile = glob && !single ? picomatch(glob, { dot: true, basename: !glob.includes("/") }) : () => true;
    // Skip secrets file by file. The charter approved the directory; it never
    // saw .env.local inside it.
    const entries = all.filter((e) => matchFile(e.rel) && !ctx.isSecret?.(e.abs));

    const out: string[] = [];
    const files: string[] = [];
    let matches = 0;

    for (const entry of entries) {
      if (matches >= MAX_MATCHES) break;
      if (ctx.signal?.aborted) throw new ToolError("Interrupted");
      let text: string;
      try {
        const buf = await readFile(entry.abs);
        if (buf.length > MAX_FILE_BYTES || buf.subarray(0, 8192).includes(0)) continue;
        text = buf.toString("utf8");
      } catch {
        continue;
      }
      const lines = text.split(/\r?\n/);
      if (lines.at(-1) === "") lines.pop();
      const hits = matcher.hits(lines, files_only ? 1 : MAX_MATCHES - matches);
      if (hits.length === 0) continue;

      const name = displayPath(ctx.cwd, entry.abs);
      files.push(name);
      matches += hits.length;
      if (!files_only) out.push(...show(name, lines, hits, context, out.length > 0));
    }

    // The matches are what the limit counts, not files that were never reached.
    const capped = matches >= MAX_MATCHES ? `\n… stopped at ${MAX_MATCHES} matches` : "";
    if (matches === 0) {
      return `${files_only ? "No files contain" : "No matches for"} /${pattern}/${ignoring ? `\n${IGNORING}` : ""}`;
    }
    return (files_only ? files : out).join("\n") + capped;
  },
});

/** One file's matches, the way grep prints them: ":" on a match, "-" around it. */
function show(name: string, lines: string[], hits: number[], context: number, notFirst: boolean): string[] {
  const out: string[] = [];
  const isHit = new Set(hits);
  let next = 0;
  let first = !notFirst;
  for (const hit of hits) {
    const from = Math.max(next, hit - context);
    // Between passages that do not touch, and between files.
    if (context > 0 && !first && (out.length === 0 || from > next)) out.push("--");
    first = false;
    for (let i = from; i <= Math.min(lines.length - 1, hit + context); i++) {
      const mark = isHit.has(i) ? ":" : "-";
      // Indentation stays: an edit has to match it.
      out.push(`${name}${mark}${i + 1}${mark} ${lines[i]!.trimEnd().slice(0, MAX_LINE_CHARS)}`);
      next = i + 1;
    }
  }
  return out;
}

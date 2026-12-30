import { parseArgs } from "node:util";

/**
 * A ridotto id as Daybook.newId writes it, 20261220-025634-ab12, or what is
 * left of one after a slip of the hand: 20261220-0256, 20261220, 025634-ab12.
 * One word that begins with digits and a dash, or is a run of six digits or more.
 */
const LIKE_AN_ID = /^(?:\d+-[\w-]*|\d{6,})$/;

/** Exported so a test can check that the documentation names every one. */
export const OPTIONS = {
  model: { type: "string" },
  models: { type: "boolean", default: false },
  effort: { type: "string" },
  privacy: { type: "string" },
  cwd: { type: "string" },
  "max-turns": { type: "string" },
  "max-cost": { type: "string" },
  "compact-at": { type: "string" },
  image: { type: "string", multiple: true },
  plan: { type: "boolean", default: false },
  undo: { type: "boolean", default: false },
  export: { type: "boolean", default: false },
  doctor: { type: "boolean", default: false },
  resume: { type: "string" },
  sessions: { type: "boolean", default: false },
  json: { type: "boolean", default: false },
  delete: { type: "string" },
  yes: { type: "boolean", default: false },
  unbound: { type: "boolean", default: false },
  demo: { type: "boolean", default: false },
  // Declared as its own flag rather than through parseArgs' allowNegative,
  // which only exists from Node 22.4 while we promise 22.
  "no-update-check": { type: "boolean", default: false },
  plain: { type: "boolean", default: false },
  interactive: { type: "boolean", short: "i", default: false },
  version: { type: "boolean", default: false },
  help: { type: "boolean", default: false },
} as const;

/**
 * `--resume` takes an optional id, which node:util cannot express: a string
 * option demands a value, so a bare `--resume` is an error and
 * `--resume "fix the bug"` swallows the task as an id. Anything after
 * `--resume` that is not shaped like a ridotto id is left alone, and the flag
 * becomes `--resume=` — empty, meaning the most recent session.
 *
 * A mistyped or shortened id is still taken as an id, so that it is refused
 * as a session that does not exist. Read as the start of the task, it would
 * be sent to the model in the most recent session instead.
 */
export function normaliseResume(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--resume") {
      const next = argv[i + 1];
      if (next !== undefined && LIKE_AN_ID.test(next)) {
        out.push(`--resume=${next}`);
        i++;
      } else {
        out.push("--resume=");
      }
      continue;
    }
    out.push(arg);
  }
  return out;
}

export function parseCli(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: normaliseResume(argv),
    allowPositionals: true,
    options: OPTIONS,
  });
  return {
    values,
    positionals,
    /** "latest", a specific id, or null when --resume was not given. */
    resumeId: values.resume === "" ? "latest" : values.resume ?? null,
    updateCheck: !values["no-update-check"],
  };
}

/** `--compact-at`: a number of tokens, or "window" to fold by the model's window alone. Null for anything else. */
export function parseCompactAt(value: string): number | null {
  if (value.trim().toLowerCase() === "window") return Infinity;
  return /^[1-9]\d*$/.test(value.trim()) ? Number(value.trim()) : null;
}

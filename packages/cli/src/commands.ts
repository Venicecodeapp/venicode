import type { Charter, Daybook, OwnCommand, RuleSource, TokensUsed } from "@venicode/core";
import { describeUse, estimateTokens, expandCommand, INIT_TASK, splitCommand } from "@venicode/core";
import type { Message, PrivacyTier } from "@venicode/venice";
import { defaultEffort, TIERS } from "@venicode/venice";
import { dollars } from "./tui/render.js";

/**
 * Slash commands.
 *
 * They are resolved here rather than inside the interface so that each one is
 * a function of state in and text out — the interactive loop only has to
 * decide what to do with the result.
 */
export interface CommandContext {
  charter: Charter;
  daybook: Daybook | null;
  /** Everything recorded this session. */
  messages: Message[];
  /** What is actually being sent to the model right now. */
  wireTokens: number;
  /** Older turns are being sent as a summary. */
  compacted: boolean;
  costUsd: number | null;
  /** The tokens the session has used, by kind. */
  used?: TokensUsed;
  /** The account's balance when Venice last mentioned it. */
  balanceUsd: number | null;
  /** What is left of the day's DIEM, when Venice says. */
  balanceDiem?: number | null;
  contextLimit: number | null;
  /** The size in tokens at which older turns are folded whatever the window; Infinity for the window alone. */
  compactAt: number;
  model: string;
  tier: PrivacyTier;
  version: string;
  cwd: string;
  /** How hard the model was told to think; null for its own default. */
  effort: string | null;
  /** The levels this model takes. */
  efforts: string[];
  /** Plan mode is on. */
  plan: boolean;
  /** Names of the pictures waiting for the next message. */
  attached: string[];
  /** The user's own commands, and the project's. */
  own: OwnCommand[];
  /** What the session may cost in US dollars; null for no limit. */
  maxCostUsd: number | null;
}

export interface CommandResult {
  /** Printed to the transcript. */
  text?: string;
  /** Leave the session. */
  exit?: boolean;
  /** Forget the conversation and start a fresh one. */
  clear?: boolean;
  /** Switch model or tier. The caller applies it, because it must re-verify. */
  setModel?: string;
  setTier?: PrivacyTier;
  /** Show the models to code with. The caller has the catalogue. */
  listModels?: boolean;
  /** How hard the model should think; null for its own default. */
  setEffort?: string | null;
  /** Turn plan mode on or off. */
  setPlan?: boolean;
  /** Leave plan mode and carry the plan out. */
  go?: boolean;
  /** Undo the last task's changes to files. */
  undo?: boolean;
  /** Path of a picture to send with the next message. */
  attach?: string;
  /** Drop the pictures waiting to be sent. */
  detach?: boolean;
  /** What one of the user's own commands says to the model. */
  say?: string;
  /** What to show in place of `say`, when that is long and not the user's own words. */
  shown?: string;
  /** Fold the older turns into a summary now. */
  compact?: boolean;
  /** Write the conversation to this file; "" for the usual name. */
  exportTo?: string;
  /** What the session may cost from now on; null lifts the limit. */
  setBudget?: number | null;
  /** Carry on another session: the one with this id, or "" to pick from a list. */
  resume?: string;
  /** Name the session; "" takes the name away. */
  rename?: string;
  /** Carry on in a copy of this session. */
  fork?: boolean;
  /** Go back to one of the user's earlier messages, in a copy. */
  rewind?: boolean;
  /** The command was not recognised. */
  unknown?: string;
}

export const COMMANDS = [
  ["/plan", "plan first and change nothing; again to turn it off"],
  ["/go", "carry out the plan"],
  ["/undo", "undo the last task's changes to files"],
  ["/init", "look through the project and write VENICODE.md, its instructions"],
  ["/image <path>", "send a picture with your next message"],
  ["/charter", "show the permission rules in force"],
  ["/ledger", "show context use and what has been compacted"],
  ["/compact", "fold the older turns into a summary now"],
  ["/cost", "show what this session has cost"],
  ["/budget [usd]", "show or set what this session may cost; off for no limit"],
  ["/export [file]", "save the conversation as a Markdown file"],
  ["/model [id]", "show or change the model"],
  ["/models", "list the models for code, with price and privacy"],
  ["/effort [level]", "show or change how hard the model thinks"],
  ["/privacy [tier]", "show or change the privacy tier"],
  ["/resume [id]", "pick an earlier session to carry on, or name one"],
  ["/rename [title]", "name this session; alone, takes the name away"],
  ["/fork", "carry on in a copy of this session"],
  ["/rewind", "go back to one of your earlier messages, in a copy"],
  ["/clear", "forget this conversation and start fresh"],
  ["/help", "this list"],
  ["/exit", "leave (Ctrl-D also works)"],
] as const;

export function isCommand(line: string): boolean {
  return splitCommand(line) !== null;
}

export function runCommand(line: string, ctx: CommandContext): CommandResult {
  const { name = "", rest: argument = "" } = splitCommand(line) ?? {};

  switch (name) {
    case "/help":
    case "/?":
      return { text: describeCommands(ctx.own) };

    case "/plan":
      return ctx.plan
        ? { setPlan: false, text: "Plan mode is off." }
        : { setPlan: true, text: "Plan mode is on: nothing is changed until you type /go." };

    case "/go":
      return ctx.plan ? { go: true } : { text: "There is no plan to carry out. /plan turns plan mode on." };

    case "/undo":
      return { undo: true };

    case "/image":
      if (argument === "clear") return { detach: true, text: "No picture goes with your next message." };
      if (argument) return { attach: argument };
      return {
        text: ctx.attached.length
          ? `With your next message: ${ctx.attached.join(", ")}. Drop with /image clear.`
          : "Usage: /image <path to a PNG, JPEG or WebP file>",
      };

    case "/init":
      return { say: INIT_TASK, shown: "/init" };

    case "/compact":
      return { compact: true };

    case "/export":
      return { exportTo: argument };

    case "/budget": {
      const now = ctx.maxCostUsd === null ? "This session has no spending limit." : `This session may cost ${dollars(ctx.maxCostUsd)}.`;
      if (!argument) return { text: `${now} Set one with /budget 2.50, lift it with /budget off.` };
      if (argument === "off" || argument === "none") return { setBudget: null, text: "No spending limit." };
      const amount = Number(argument.replace(/^\$/, ""));
      if (!Number.isFinite(amount) || amount <= 0) return { text: "Give an amount in US dollars, for example /budget 2.50, or /budget off." };
      const spent = ctx.costUsd ?? 0;
      return {
        setBudget: amount,
        text: `This session may cost ${dollars(amount)}${spent >= amount ? `, and it has already cost ${dollars(spent)}: nothing more is sent until you raise it` : ""}.`,
      };
    }

    case "/charter":
      return { text: describeCharter(ctx.charter) };

    case "/ledger":
      return { text: describeLedger(ctx) };

    case "/cost":
      return { text: describeCost(ctx) };

    case "/model":
      if (!argument) return { text: `model: ${ctx.model}` };
      return { setModel: argument, text: `model → ${argument}` };

    case "/models":
      return { listModels: true };

    case "/effort": {
      if (ctx.efforts.length === 0) return { text: `${ctx.model} has no effort setting.` };
      const usual = defaultEffort(ctx.efforts) ?? "the model's own";
      const choices = `Pick one of: ${ctx.efforts.join(", ")}, or default.`;
      if (!argument) return { text: `effort: ${ctx.effort ?? `${usual} (default)`}. ${choices}` };
      if (argument === "default") return { setEffort: null, text: `effort → ${usual} (default)` };
      if (!ctx.efforts.includes(argument)) return { text: `${ctx.model} does not know that level. ${choices}` };
      return { setEffort: argument, text: `effort → ${argument}` };
    }

    case "/privacy": {
      if (!argument) return { text: `privacy: ${ctx.tier}` };
      if (!(TIERS as readonly string[]).includes(argument)) {
        return { text: `Not a tier. Pick one of: ${TIERS.join(", ")}` };
      }
      return { setTier: argument as PrivacyTier, text: `privacy → ${argument}` };
    }

    case "/resume":
      // What to do about it is the caller's: it has the sessions, and the list to pick from.
      return {
        resume: argument,
        text: ctx.daybook
          ? `This session is ridotto ${ctx.daybook.id}.\nReopen it later with: venicode --resume ${ctx.daybook.id}`
          : "No session yet. One is recorded from your first message on.",
      };

    case "/rename":
      if (!ctx.daybook) return { text: "There is no session to name yet. One is recorded from your first message on." };
      return { rename: argument };

    case "/fork":
      if (!ctx.daybook) return { text: "There is no session to copy yet. One is recorded from your first message on." };
      return { fork: true };

    case "/rewind":
      if (!ctx.daybook) return { text: "There is nothing to go back to yet." };
      return { rewind: true };

    case "/clear":
      return { clear: true, text: "Conversation cleared. The daybook on disk is untouched." };

    case "/exit":
    case "/quit":
      return { exit: true };

    default: {
      // Tried last: a file cannot take the place of a command that is built in.
      const say = expandCommand(line, ctx.own);
      return say === null ? { unknown: name } : { say };
    }
  }
}

function describeCommands(own: OwnCommand[]): string {
  const lines = COMMANDS.map(([usage, what]) => `  ${usage.padEnd(18)}${what}`);
  const builtIn = new Set(COMMANDS.map(([usage]) => usage.split(" ")[0]));
  const usable = own.filter(({ name }) => !builtIn.has(name as never));
  if (usable.length > 0) {
    lines.push("", "Your own:", ...usable.map((c) => `  ${c.name.padEnd(18)}${c.about}${c.source === "project" ? "  (this project's)" : ""}`));
  }
  lines.push("", ...KEYS);
  return lines.join("\n");
}

/** The keys that are not obvious, said where somebody looks for help. */
const KEYS = [
  "Keys:",
  "  @ then Tab        finish the path of a file in the project",
  "  Ctrl-R            search what you sent before; again for an older match, Enter takes it, Esc gives the line back",
  "  At an approval    y yes · n no · a always, for this session · A always, from now on, in this project (saved in ~/.venicode/charter.json)",
];

function describeCharter(charter: Charter): string {
  const lines: string[] = [];
  const section = (title: string, source: RuleSource): void => {
    const rules = charter.rulesFrom(source);
    if (rules.length === 0) return;
    lines.push(title, ...rules.map((r) => `  ${r.decision.padEnd(6)}${r.tool.padEnd(7)}${r.match}`), "");
  };
  section("Your rules, tried first:", "user");
  section("Built-in rules, for what yours do not cover:", "built-in");
  section("This project's rules, which can only make the answer stricter:", "project");
  lines.push(
    `${charter.config.denyAlways.length} hard denials that no approval can override.`,
    "Change your rules in ~/.venicode/charter.json. Built-in hard denials cannot be removed.",
  );
  return lines.join("\n");
}

function describeCost({ costUsd, used, balanceUsd, balanceDiem, maxCostUsd }: CommandContext): string {
  const lines = [
    costUsd === null
      ? "Nothing has been charged yet, or the model has no listed price."
      : `This session: ${dollars(costUsd)}`,
  ];
  if (used) lines.push(...describeUse(used));
  if (maxCostUsd !== null) lines.push(`Its limit: ${dollars(maxCostUsd)} (/budget changes it)`);
  if (balanceUsd !== null) lines.push(`Venice balance before the last request: ${dollars(balanceUsd)}`);
  if (balanceDiem != null) lines.push(`DIEM left before the last request: ${balanceDiem.toFixed(2)}`);
  return lines.join("\n");
}

/**
 * The size at which older turns are folded into a summary: three quarters of
 * the model's window, or the size set with --compact-at, whichever comes first.
 */
export function foldsAt(contextLimit: number | null, compactAt: number): { tokens: number; why: string } | null {
  const byWindow = contextLimit ? Math.round(contextLimit * 0.75) : null;
  const bySize = Number.isFinite(compactAt) && compactAt > 0 ? compactAt : null;
  if (byWindow !== null && (bySize === null || byWindow <= bySize)) return { tokens: byWindow, why: "75% of the window" };
  if (bySize !== null) return { tokens: bySize, why: "the size set for this session (--compact-at changes it)" };
  return null;
}

function describeLedger(ctx: CommandContext): string {
  const recorded = estimateTokens(ctx.messages);
  const lines = [
    `Recorded this session: ${ctx.messages.length} messages, about ${recorded.toLocaleString()} tokens.`,
    `Being sent to the model: about ${ctx.wireTokens.toLocaleString()} tokens.`,
  ];

  if (ctx.contextLimit) {
    const share = Math.round((ctx.wireTokens / ctx.contextLimit) * 100);
    lines.push(`Context window: ${ctx.contextLimit.toLocaleString()} tokens — ${share}% used.`);
  }
  const at = foldsAt(ctx.contextLimit, ctx.compactAt);
  lines.push(
    at === null
      ? "The model's context window is unknown and no size is set, so nothing is being compacted."
      : `Older turns are folded at about ${at.tokens.toLocaleString()} tokens: ${at.why}.`,
  );

  if (ctx.compacted) {
    lines.push("", "Older turns have been folded into a summary. The daybook still has all of it.");
  }
  return lines.join("\n");
}

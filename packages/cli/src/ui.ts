import type { AgentEvent } from "@venicode/core";
import { tierBadge, type PrivacyTier } from "@venicode/venice";
import { nudgeNote, retryNote } from "./tui/render.js";

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);

export const dim = c("2");
export const bold = c("1");
export const red = c("31");
export const green = c("32");
export const yellow = c("33");
export const cream = c("38;5;223");

/** The status line. The product's main claim, kept on screen. */
export function statusLine(tier: PrivacyTier, model: string, turns: number): string {
  const badge = tier === "sealed" ? green(tierBadge(tier)) : yellow(tierBadge(tier));
  return dim(`${badge} · ${model} · turn ${turns}`);
}

export function renderEvent(event: AgentEvent): void {
  switch (event.type) {
    case "text":
      process.stdout.write(event.text);
      break;
    case "tool-start":
      process.stdout.write(`\n${dim("⏺")} ${bold(event.name)} ${dim(truncate(event.target, 70))}`);
      break;
    case "tool-end":
      process.stdout.write(event.ok ? ` ${green("✓")}\n` : ` ${red("✗")}\n  ${dim(firstLine(event.result))}\n`);
      break;
    case "retry":
      process.stdout.write(`\n${dim(`⎯ ${retryNote(event)}`)}\n`);
      break;
    case "nudge":
      process.stdout.write(`\n${dim(`⎯ ${nudgeNote(event.why)}`)}\n`);
      break;
    case "ledger": {
      const what = [
        event.summarised > 0 ? `folded ${event.summarised} older messages` : null,
        event.elided > 0 ? `trimmed ${event.elided} oversized tool results` : null,
      ].filter(Boolean).join(" and ");
      process.stdout.write(`\n${dim(`⎯ ledger: ${what}, ${event.before} → ${event.after} tokens`)}\n`);
      break;
    }
    case "done":
      if (event.reason === "max-turns") {
        process.stdout.write(`\n${yellow("Stopped: turn limit reached.")}\n`);
      } else if (event.reason === "cut-off") {
        process.stdout.write(`\n${yellow("Stopped: the answer kept running into the model's length limit.")}\n`);
      } else if (event.reason === "aborted") {
        process.stdout.write(`\n${yellow("Interrupted.")}\n`);
      } else {
        process.stdout.write("\n");
      }
      break;
    default:
      break;
  }
}

function truncate(s: string, n: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n)}…` : flat;
}

function firstLine(s: string): string {
  return truncate(s.split("\n")[0] ?? "", 100);
}

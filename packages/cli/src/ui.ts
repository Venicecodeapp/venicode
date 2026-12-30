import { visible, type AgentEvent } from "@venicode/core";
import { tierBadge, type PrivacyTier } from "@venicode/venice";
import { cleanPiece, nudgeNote, retryNote, stopNote } from "./tui/render.js";
import { clip } from "./tui/width.js";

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

/** A carriage return at the end of the last piece of the answer, held until the next piece shows what it was. */
let held = "";

/** The tool whose line the cursor is still on, so that its tick can go behind it. */
let onLine: string | null = null;
/** How the tools that are still running were shown. Reads run side by side and end in any order. */
const running = new Map<string, string>();
const keyOf = (event: { name: string; target: string }): string => `${event.name}\0${event.target}`;

/**
 * What `--plain` prints for an event.
 *
 * Everything in an event that came from the model, a tool or a file is made
 * visible before it is written. Printed raw, an answer could retitle the
 * window, write to the clipboard or wipe what stands above it, and a command
 * could paint over its own name, in a terminal and in a log read with `cat`.
 */
export function renderEvent(event: AgentEvent): void {
  if (event.type === "text") {
    const piece = cleanPiece(held, event.text);
    held = piece.held;
    onLine = null;
    process.stdout.write(piece.text);
    return;
  }
  // Nothing more follows on that line of the answer, so what was held is shown.
  if (held) {
    process.stdout.write(visible(held));
    held = "";
  }
  switch (event.type) {
    case "turn":
      running.clear();
      onLine = null;
      break;
    case "tool-start": {
      const shown = `${bold(visible(event.name))} ${dim(truncate(visible(event.label ?? event.target), 70))}`;
      process.stdout.write(`\n${dim("⏺")} ${shown}`);
      onLine = keyOf(event);
      running.set(onLine, shown);
      break;
    }
    case "helper":
      onLine = null;
      process.stdout.write(`\n  ${dim(`· ${visible(event.name)} ${truncate(visible(event.target || "."), 70)}`)}`);
      break;
    case "tool-end": {
      const key = keyOf(event);
      const mark = event.ok ? green("✓") : red("✗");
      // Another tool's line came after this one's, so the tick says whose it is.
      const line = onLine === key ? ` ${mark}` : `\n  ${mark} ${running.get(key) ?? bold(visible(event.name))}`;
      const why = event.ok ? "" : `\n  ${dim(firstLine(visible(event.result.slice(0, 400))))}`;
      running.delete(key);
      onLine = null;
      process.stdout.write(`${line}${why}${running.size === 0 ? "\n" : ""}`);
      break;
    }
    case "retry":
      process.stdout.write(`\n${dim(`⎯ ${visible(retryNote(event))}`)}\n`);
      break;
    case "nudge":
      process.stdout.write(`\n${dim(`⎯ ${nudgeNote(event.why)}`)}\n`);
      break;
    case "notice":
      process.stdout.write(`\n${dim(`⎯ ${visible(event.text)}`)}\n`);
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
      process.stdout.write(stopNote(event.reason) ? `\n${yellow(stopNote(event.reason)!)}\n` : "\n");
      break;
    default:
      break;
  }
}

/** One line, cut between characters so that half of an emoji is never printed. */
function truncate(s: string, n: number): string {
  return clip(s.replace(/\s+/g, " ").trim(), n + 1);
}

function firstLine(s: string): string {
  return truncate(s.split("\n")[0] ?? "", 100);
}

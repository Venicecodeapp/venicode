import type { Message } from "@venicode/venice";
import { SUMMARY_MARK } from "./ledger.js";
import { isOnlyNote, withoutNotes } from "./notes.js";

export interface TranscriptInfo {
  id: string;
  model: string;
  tier: string;
  createdAt?: string;
}

/** The one argument that says what a call was about. Never a file's content. */
const SUBJECT = ["path", "command", "pattern", "url", "query", "task"];

function subject(args: string): string {
  try {
    const input = JSON.parse(args) as Record<string, unknown>;
    const key = SUBJECT.find((name) => typeof input[name] === "string");
    const text = key ? String(input[key]).replace(/\s+/g, " ").trim() : "";
    return text.length > 120 ? `${text.slice(0, 119)}…` : text;
  } catch {
    return "";
  }
}

/** Fenced so that nothing in it is taken for Markdown; the fence is longer than any run of backticks inside. */
function code(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence} ${text} ${fence}`;
}

/**
 * A session as a Markdown document to keep or pass on: what was asked, what
 * was answered, and which tools were used on what. Left out on purpose: the
 * system prompt, the notes venicode adds for the model, and everything the
 * tools returned, which is where file contents and command output live.
 */
export function transcriptMarkdown(messages: Message[], info: TranscriptInfo): string {
  const out: string[] = [`# venicode session ${info.id}`, ""];
  out.push([info.model, info.tier, info.createdAt?.slice(0, 16).replace("T", " ")].filter(Boolean).join(" · "), "");
  const failed = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "tool" && message.tool_call_id && message.content?.startsWith("Error:")) {
      failed.set(message.tool_call_id, message.content.split("\n")[0]!.slice(7, 200));
    }
  }

  for (const message of messages) {
    if (message.role === "user") {
      if (isOnlyNote(message.content) || message.content?.startsWith(SUMMARY_MARK)) continue;
      const pictures = message.images?.length ? `\n\n*${message.images.length} picture${message.images.length === 1 ? "" : "s"} attached*` : "";
      out.push("## You", "", `${withoutNotes(message.content ?? "").trim()}${pictures}`, "");
    }
    if (message.role === "assistant") {
      const text = (message.content ?? "").trim();
      const calls = message.tool_calls ?? [];
      if (!text && calls.length === 0) continue;
      out.push("## venicode", "");
      if (text) out.push(text, "");
      for (const call of calls) {
        const what = subject(call.function.arguments);
        const error = failed.get(call.id);
        out.push(`- ${code(what ? `${call.function.name} ${what}` : call.function.name)}${error ? ` — failed: ${error}` : ""}`);
      }
      if (calls.length > 0) out.push("");
    }
  }
  return `${out.join("\n").trimEnd()}\n`;
}

/** What /init asks the model for: a first project instruction file, from the project itself. */
export const INIT_TASK = `Write the instructions for working in this project, for a coding agent that has never seen it, as VENICODE.md in the project's top folder.

First look: the README, the package or build files, the folder layout, the tests, the CI configuration, and any AGENTS.md or CLAUDE.md that is already there. Then write only what you found and what an agent would get wrong without being told:
- what the project is, in two or three sentences
- the exact commands to install, build, run, test (one test file as well as all of them), lint and type-check
- how the code is laid out: which folder holds what
- conventions the code actually follows that a newcomer would break
- things to keep away from: generated files, vendored code, files that must not be edited by hand

Keep it under 60 lines. No general advice about writing good code, nothing you are guessing, no secrets. If VENICODE.md already exists, improve it instead of replacing what is right in it. If the folder holds no project yet, say so and write nothing.`;

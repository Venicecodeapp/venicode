/**
 * What the system's notifications say while the window is not in front.
 *
 * A notification is read at a glance, by anyone near the screen, and it stays
 * in the system's list. So it names the tool and what it is aimed at, in one
 * short line, and never what a file holds or what the model answered.
 */
export interface Notice {
  title: string;
  body: string;
}

const LONGEST = 120;

/** The first line, without control characters, cut where it runs long. */
function oneLine(text: string): string {
  const line = (text.split(/\r?\n/).find((part) => part.trim() !== "") ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
  return line.length > LONGEST ? `${line.slice(0, LONGEST)}…` : line;
}

export function approvalNotice(tool: string, target: string): Notice {
  const aim = oneLine(target);
  return { title: "venicode is waiting for your answer", body: aim ? `${oneLine(tool)}: ${aim}` : oneLine(tool) };
}

const ENDINGS: Record<string, Notice> = {
  stop: { title: "venicode has finished", body: "The task is done. The answer is in the window." },
  "max-turns": { title: "venicode stopped", body: "The task reached its turn limit." },
  dropped: { title: "venicode stopped", body: "The connection kept dropping in the middle of the answer." },
  "cut-off": { title: "venicode stopped", body: "The answer kept running into the model's length limit." },
  filtered: { title: "venicode stopped", body: "A content filter on the model's side ended the answer." },
  budget: { title: "venicode stopped", body: "The session reached its spending limit." },
  error: { title: "venicode stopped", body: "The task ended with an error. The window says which." },
};

/** Nothing for a task the user stopped: they know. */
export function finishedNotice(reason: string): Notice | null {
  return ENDINGS[reason] ?? null;
}

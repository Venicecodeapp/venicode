const OPEN = "<think>";
const CLOSE = "</think>";

/**
 * Takes the thinking out of an answer that begins with it.
 *
 * Older reasoning models write `<think>…</think>` at the top of `content`
 * where newer ones use `reasoning_content`. Left there it would be shown as
 * the answer, stored, and sent back on every later turn.
 *
 * Only a tag that opens the content counts. The same letters further down
 * are something the model wrote, about HTML for instance, and stay put.
 */
export class ThinkSplitter {
  private state: "opening" | "thinking" | "between" | "answering" = "opening";
  /** Text that cannot be placed yet, because it may be the first half of a tag. */
  private held = "";

  constructor(
    private readonly onThinking: (fragment: string) => void,
    private readonly onText: (fragment: string) => void,
  ) {}

  push(fragment: string): void {
    const text = this.held + fragment;
    this.held = "";
    if (this.state === "opening") this.open(text);
    else if (this.state === "thinking") this.think(text);
    else this.answer(text);
  }

  /** The stream is over: what was held back for a tag that never came is text after all. */
  end(): void {
    const left = this.held;
    this.held = "";
    if (this.state === "thinking") this.say(this.onThinking, left);
    else this.say(this.onText, left);
  }

  private open(text: string): void {
    const start = text.trimStart();
    if (start.startsWith(OPEN)) {
      this.state = "thinking";
      this.think(start.slice(OPEN.length));
    } else if (OPEN.startsWith(start)) {
      // Too little to tell yet.
      this.held = text;
    } else {
      this.state = "answering";
      this.say(this.onText, text);
    }
  }

  private think(text: string): void {
    const end = text.indexOf(CLOSE);
    if (end === -1) {
      // The closing tag may have been cut in two by the network.
      const kept = text.length - tagBegun(text);
      this.held = text.slice(kept);
      this.say(this.onThinking, text.slice(0, kept));
      return;
    }
    this.say(this.onThinking, text.slice(0, end));
    this.state = "between";
    this.answer(text.slice(end + CLOSE.length));
  }

  /** The blank lines between the thinking and the answer belong to neither. */
  private answer(text: string): void {
    const rest = this.state === "between" ? text.trimStart() : text;
    if (rest) this.state = "answering";
    this.say(this.onText, rest);
  }

  private say(to: (fragment: string) => void, fragment: string): void {
    if (fragment) to(fragment);
  }
}

/** How many characters at the end of `text` could be the start of the closing tag. */
function tagBegun(text: string): number {
  for (let n = Math.min(text.length, CLOSE.length - 1); n > 0; n--) {
    if (CLOSE.startsWith(text.slice(-n))) return n;
  }
  return 0;
}

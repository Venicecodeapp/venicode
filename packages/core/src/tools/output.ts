/** Enough of the start to see what ran, and more of the end, where the result is. */
const HEAD = 8_000;
const TAIL = 22_000;

/**
 * What a command printed, with the middle left out when it is too long.
 *
 * The end matters most: that is where a test run says what failed. Keeping
 * only the start would hand the model a thousand passing tests and no result.
 */
export class OutputWindow {
  private head = "";
  private tail = "";
  private dropped = 0;

  constructor(private readonly headMax = HEAD, private readonly tailMax = TAIL) {}

  push(text: string): void {
    const room = this.headMax - this.head.length;
    this.head += text.slice(0, room);
    this.tail += text.slice(room);
    // Trimmed in batches: slicing on every chunk would copy the tail each time.
    if (this.tail.length > this.tailMax * 2) this.trim();
  }

  private trim(): void {
    const excess = this.tail.length - this.tailMax;
    if (excess <= 0) return;
    this.tail = this.tail.slice(excess);
    this.dropped += excess;
  }

  toString(): string {
    this.trim();
    if (this.dropped === 0) return this.head + this.tail;
    return (
      `${this.head}\n\n… [${this.dropped.toLocaleString("en-US")} characters left out here. ` +
      `To see them, run a narrower command or send the output to a file and read it in parts.]\n\n${this.tail}`
    );
  }
}

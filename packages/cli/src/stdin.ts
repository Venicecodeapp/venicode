import type { Readable } from "node:stream";

/**
 * The most that is taken from standard input. A diff or a log worth sending
 * fits many times over; more than this is a mistake, or a file the agent
 * should read for itself.
 */
export const PIPED_LIMIT = 1024 * 1024;

export type Piped =
  /** Everything that was piped in, which is nothing when the input was empty. */
  | { kind: "text"; text: string }
  | { kind: "too-large" }
  /** Nothing arrived in the time allowed, and the input is still open. */
  | { kind: "silent" };

export interface PipedOptions {
  limit?: number;
  /**
   * How long to wait for the first byte; null to wait until the input ends.
   * A script, an ssh session or a CI job can hand over an input that is open
   * and never says anything, and a task given on the command line must not
   * wait on that. Once something has arrived there is somebody writing, and
   * all of it is read.
   */
  patienceMs: number | null;
}

/**
 * What was piped in: `git diff | venicode "review this"`.
 *
 * Only for an input that is not a terminal. At a terminal the keyboard is for
 * answering questions, and reading it to its end would swallow the answers.
 */
export function readPiped(input: Readable, opts: PipedOptions): Promise<Piped> {
  const limit = opts.limit ?? PIPED_LIMIT;
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: Piped): void => {
      if (timer) clearTimeout(timer);
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("error", onEnd);
      // Left flowing, an open input would keep the process from ever exiting.
      input.pause();
      resolve(result);
    };
    const onData = (chunk: Buffer | string): void => {
      if (timer) clearTimeout(timer);
      timer = null;
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      size += bytes.length;
      if (size > limit) finish({ kind: "too-large" });
      else chunks.push(bytes);
    };
    // An input that cannot be read is an input with nothing in it.
    const onEnd = (): void => finish({ kind: "text", text: Buffer.concat(chunks).toString("utf8") });

    if (opts.patienceMs !== null) timer = setTimeout(() => finish({ kind: "silent" }), opts.patienceMs);
    input.on("data", onData);
    input.once("end", onEnd);
    input.once("error", onEnd);
    input.resume();
  });
}

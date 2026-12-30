import { VeniceError, VeniceHttpError, VeniceStreamError } from "./errors.js";
import { LONGEST_WAIT, SHORTEST_WAIT } from "./wait.js";

/** Told to the interface before each wait, so a pause does not look like a hang. */
export interface RetryNotice {
  /** 1 for the first retry. */
  attempt: number;
  of: number;
  delayMs: number;
  /** One short phrase: "Venice is limiting requests", "the connection dropped". */
  reason: string;
}

export interface RetryOptions {
  signal?: AbortSignal | undefined;
  onRetry?: ((notice: RetryNotice) => void) | undefined;
  /** How many times to try again after the first attempt. */
  retries?: number;
  /** Injected for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

export const RETRIES = 4;
const FIRST_DELAY = 1_000;

/**
 * Try again when trying again can help.
 *
 * A dropped connection or a busy server passes; a wrong key, an empty balance
 * or a prompt that is too long does not, and repeating those only hides the
 * message the user needs to see.
 */
export async function withRetry<T>(attempt: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const { signal, onRetry, retries = RETRIES, sleep = pause, random = Math.random } = opts;

  for (let n = 1; ; n++) {
    try {
      return await attempt();
    } catch (err) {
      // An interrupt surfaces as whatever the transport was doing at the time.
      if (signal?.aborted) throw err;
      const reason = whyRetry(err);
      if (reason === null || n > retries) throw explain(err);

      const asked = err instanceof VeniceHttpError ? err.retryAfterMs : null;
      if (asked !== null && asked > LONGEST_WAIT) throw explain(err);
      // Spread out, so that clients cut off together do not return together.
      const own = FIRST_DELAY * 2 ** (n - 1) * (0.75 + random() / 2);
      const delayMs = Math.round(asked === null ? own : Math.max(asked, SHORTEST_WAIT));
      onRetry?.({ attempt: n, of: retries, delayMs, reason });
      await sleep(delayMs, signal);
    }
  }
}

/** Why another attempt could succeed, or null when it could not. */
export function whyRetry(err: unknown): string | null {
  if (err instanceof VeniceHttpError) {
    if (err.isRateLimit) return "Venice is limiting requests";
    if (err.status === 408 || err.status >= 500) return `Venice had a problem (${err.status})`;
    if (err.midStream) return refusesTheRequest(err) ? null : "Venice reported a problem";
    return null;
  }
  if (err instanceof VeniceStreamError) return "the answer was cut off";
  if (isNetworkError(err)) return "the connection failed";
  return null;
}

/**
 * An error sent inside a stream has no status to sort it by. Most are the
 * server's own trouble and pass. One that blames the request, or its length,
 * will be said again about the same request.
 */
function refusesTheRequest(err: VeniceHttpError): boolean {
  return err.type === "invalid_request_error" || err.isContextOverflow;
}

/** `fetch` reports every network failure as a TypeError with the cause attached. */
function isNetworkError(err: unknown): err is TypeError {
  return err instanceof TypeError && (err.cause !== undefined || /fetch failed|terminated|network/i.test(err.message));
}

/** "fetch failed" tells nobody anything. */
function explain(err: unknown): unknown {
  if (!isNetworkError(err)) return err;
  const code = (err.cause as { code?: string } | undefined)?.code;
  return new VeniceError(`Could not reach Venice${code ? ` (${code})` : ""}. Check your internet connection.`, err);
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const stop = (): void => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

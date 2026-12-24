/**
 * Longer than this and the person should decide, not the program. A minute is
 * the longest window Venice counts requests in; the rest is for its clock and
 * ours not agreeing to the second.
 */
export const LONGEST_WAIT = 65_000;
/** Asking again at once is how a client talks itself into a longer block. */
export const SHORTEST_WAIT = 1_000;

/** When an allowance returns, as a Unix time in milliseconds on Venice's clock. */
const RESET_HEADERS = [
  // The minute's requests.
  "x-ratelimit-reset-requests",
  // The half minute in which too many requests failed.
  "x-ratelimit-resets",
];

/**
 * How long Venice asked us to wait, or null when it did not say.
 *
 * `Retry-After` counts from now, in seconds or as a date. A rate limit
 * otherwise comes with the time its window ends.
 */
export function waitAsked(res: Response): number | null {
  const after = res.headers.get("retry-after")?.trim();
  if (after) {
    const ms = /^\d+(\.\d+)?$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
    return Number.isFinite(ms) ? Math.max(0, ms) : null;
  }
  return res.status === 429 ? untilReset(res.headers) : null;
}

/**
 * The end of a window is read against this machine's clock, which may be off.
 * Both windows are a minute or less, so a wait beyond that is the two clocks
 * disagreeing and is cut down to it. A time already past says nothing at all,
 * and the ordinary waits are used instead.
 *
 * The later of the two is taken. Waiting until then is always safe, and a
 * request that comes back too early is counted as one more that failed.
 */
function untilReset(headers: Headers): number | null {
  const now = Date.now();
  const waits = RESET_HEADERS.map((name) => Number(headers.get(name)?.trim() || NaN) - now).filter((ms) => ms > 0);
  return waits.length > 0 ? Math.min(Math.max(...waits), LONGEST_WAIT) : null;
}

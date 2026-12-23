export class VeniceError extends Error {
  override readonly name: string = "VeniceError";
  constructor(message: string, override readonly cause?: unknown) {
    super(message);
  }
}

/** HTTP-level failure with the status we got back. */
export class VeniceHttpError extends VeniceError {
  override readonly name = "VeniceHttpError";
  constructor(
    readonly status: number,
    readonly body: string,
    /** How long Venice asked us to wait, when it said. */
    readonly retryAfterMs: number | null = null,
  ) {
    super(describe(status, body));
  }

  static async from(res: Response): Promise<VeniceHttpError> {
    return new VeniceHttpError(res.status, await res.text().catch(() => ""), waitAsked(res));
  }
  get isRateLimit(): boolean {
    return this.status === 429;
  }
  get isAuth(): boolean {
    return this.status === 401 || this.status === 403;
  }
  get isContextOverflow(): boolean {
    return this.status === 400 && /context|token|too long/i.test(this.body);
  }
}

const PLAIN: Record<number, string> = {
  401: "Venice rejected the API key",
  402: "Not enough Venice credit, or the key's spending limit is reached",
  429: "Venice is limiting requests on your account",
};

/** `{ field: { _errors: ["is required"] } }`, however deep, as "field: is required". */
function fieldErrors(value: unknown, path: string[] = []): string[] {
  if (typeof value !== "object" || value === null || path.length > 6) return [];
  return Object.entries(value).flatMap(([key, inner]) =>
    key === "_errors" && Array.isArray(inner)
      ? inner.map((said) => (path.length > 0 ? `${path.join(".")}: ${String(said)}` : String(said)))
      : fieldErrors(inner, [...path, key]),
  );
}

function listedIssues(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((issue: { path?: unknown; message?: unknown } | null) => {
    if (typeof issue?.message !== "string") return [];
    return [Array.isArray(issue.path) && issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message];
  });
}

/** Venice's own sentence, taken out of the JSON around it. */
function describe(status: number, body: string): string {
  let said = body;
  try {
    const { error, details, issues } = JSON.parse(body) as {
      error?: string | { message?: string };
      details?: unknown;
      issues?: unknown;
    };
    said = (typeof error === "string" ? error : error?.message) ?? body;
    // "Invalid request" alone helps nobody; which field was wrong does.
    const wrong = [...fieldErrors(details), ...listedIssues(issues)];
    if (wrong.length > 0) said = `${said.replace(/[.:\s]+$/, "")} (${wrong.join("; ")})`;
  } catch {
    // Not JSON: a proxy's HTML page, or nothing.
  }
  said = /^\s*</.test(said) ? "" : said.trim().slice(0, 400);
  return `${PLAIN[status] ?? `Venice returned ${status}`}${said ? `: ${said}` : ""}`;
}

/**
 * `Retry-After` in seconds or as a date; for a rate limit, Venice otherwise
 * says when the minute's allowance returns, as a Unix time in milliseconds.
 */
function waitAsked(res: Response): number | null {
  const after = res.headers.get("retry-after")?.trim();
  const reset = res.status === 429 ? res.headers.get("x-ratelimit-reset-requests")?.trim() : undefined;
  const ms = after
    ? /^\d+(\.\d+)?$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now()
    : reset ? Number(reset) - Date.now() : NaN;
  return Number.isFinite(ms) ? Math.max(0, ms) : null;
}

/** The stream ended before the model said it was finished. */
export class VeniceStreamError extends VeniceError {
  override readonly name = "VeniceStreamError";
}

/**
 * Thrown when the requested privacy tier cannot be honoured.
 * Never caught-and-downgraded: failing closed is the whole product.
 */
export class PrivacyUnavailableError extends VeniceError {
  override readonly name = "PrivacyUnavailableError";
  constructor(readonly requested: string, readonly model: string, reason: string) {
    super(`Cannot run ${model === "-" ? "" : `${model} `}at "${requested}": ${reason}`);
  }
}

export class NotImplementedError extends VeniceError {
  override readonly name = "NotImplementedError";
}

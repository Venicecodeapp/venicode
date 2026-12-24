import { waitAsked } from "./wait.js";

export class VeniceError extends Error {
  override readonly name: string = "VeniceError";
  constructor(message: string, override readonly cause?: unknown) {
    super(message);
  }
}

/**
 * A failure that Venice reported. It usually comes with a status. Sometimes
 * the status is 200 and the failure is where the answer should be: an error
 * sent as an event of the stream, or a reply that is no stream at all. Those
 * are kept here too, so that every failure is sorted by the same questions.
 */
export class VeniceHttpError extends VeniceError {
  override readonly name = "VeniceHttpError";
  constructor(
    readonly status: number,
    readonly body: string,
    /** How long Venice asked us to wait, when it said. */
    readonly retryAfterMs: number | null = null,
    /** The error came as an event of a stream that had begun. `status` is then the 200 it began with. */
    readonly midStream: boolean = false,
  ) {
    super(describe(status, body, midStream));
  }

  static async from(res: Response): Promise<VeniceHttpError> {
    return new VeniceHttpError(res.status, await res.text().catch(() => ""), waitAsked(res));
  }

  /**
   * From the `data: {"error": …}` event of a stream. When the model is
   * overloaded Venice adds `retry_after`, in seconds.
   */
  static fromEvent(event: { error?: unknown }): VeniceHttpError {
    const asked = Number((event.error as { retry_after?: unknown } | null)?.retry_after ?? NaN);
    return new VeniceHttpError(200, JSON.stringify(event), Number.isFinite(asked) ? Math.max(0, asked * 1000) : null, true);
  }

  /** Venice's name for the failure where it gives one, such as `context_length_exceeded`. */
  get code(): string | null {
    return read(this.body).code;
  }
  /** The kind of failure where Venice gives one, such as `invalid_request_error`. */
  get type(): string | null {
    return read(this.body).type;
  }
  get isRateLimit(): boolean {
    return this.status === 429;
  }
  /**
   * Venice did not accept the key itself. It also answers 401 and 403 to a
   * key that is fine, for a model the account may not use or a place it may
   * not be used from; `keyVerdict` tells the two apart.
   */
  get isAuth(): boolean {
    return keyRefused(this.status, read(this.body));
  }
  /** Nothing authenticated the request: Venice answered with its offer to pay per request instead. */
  get isKeyMissing(): boolean {
    return this.status === 402 && read(this.body).noKey;
  }
  /**
   * The conversation no longer fits the model's window. Up front that is a
   * 400. Inside a stream there is no status left to say so, only what the
   * error calls itself, and only its sentence is searched: the event around
   * it may count tokens of its own.
   */
  get isContextOverflow(): boolean {
    const said = read(this.body);
    if (said.code === "context_length_exceeded") return true;
    if (this.midStream) return said.type === "invalid_request_error" && TOO_LONG.test(said.sentence);
    return this.status === 400 && TOO_LONG.test(this.body) && !NOT_LENGTH.test(this.body);
  }
}

const TOO_LONG = /context|token|too long/i;
/** A request with a bad max_tokens names tokens too, and no amount of folding mends it. */
const NOT_LENGTH = /invalid request parameters|max_(?:completion_)?tokens/i;

export type KeyVerdict = "wrong-key" | "not-allowed";

/**
 * What a failed request says about the API key, for a caller that has to
 * decide whether the key it was given is worth keeping.
 *
 * - `"wrong-key"`: Venice did not accept the key itself. It is mistyped,
 *   deleted or expired, or its account cannot use the API. The same key will
 *   fail again.
 * - `"not-allowed"`: the key is fine, but this request is not allowed with it:
 *   a model for Pro accounts, a model outside the key's privacy setting, an
 *   address or a region that is blocked. Keep the key and show the error's
 *   message, which is Venice's own sentence about what stood in the way.
 * - `null`: the failure says nothing about the key (no credit, a busy server,
 *   no connection), or no key reached Venice at all (`isKeyMissing`).
 */
export function keyVerdict(err: unknown): KeyVerdict | null {
  if (!(err instanceof VeniceHttpError)) return null;
  if (err.isAuth) return "wrong-key";
  return err.status === 401 || err.status === 403 ? "not-allowed" : null;
}

/** What an error body holds, as far as this file asks. */
interface Said {
  /** Venice's own sentence, taken out of the JSON around it. Empty when there is none to show. */
  sentence: string;
  code: string | null;
  type: string | null;
  /** The body is the payment offer Venice sends when a request carries no credentials. */
  noKey: boolean;
  /** A page of HTML: a proxy's, or the sign-in page of a network. */
  page: boolean;
}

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

/** Most bodies are `{ "error": "sentence" }`. Some keep OpenAI's shape, with the sentence, a type and a code inside `error`. */
function read(body: string): Said {
  let sentence = body;
  let code: unknown;
  let type: unknown;
  let noKey = false;
  try {
    const json = JSON.parse(body) as { error?: unknown; code?: unknown; details?: unknown; issues?: unknown; x402Version?: unknown };
    const inner = (typeof json.error === "object" && json.error !== null ? json.error : {}) as Record<string, unknown>;
    const said = typeof json.error === "string" ? json.error : inner.message;
    if (typeof said === "string") sentence = said;
    // "Invalid request" alone helps nobody; which field was wrong does.
    const wrong = [...fieldErrors(json.details), ...listedIssues(json.issues)];
    if (wrong.length > 0) sentence = `${sentence.replace(/[.:\s]+$/, "")} (${wrong.join("; ")})`;
    code = inner.code ?? json.code;
    type = inner.type;
    noKey = json.x402Version !== undefined;
  } catch {
    // Not JSON: a proxy's HTML page, or nothing.
  }
  const page = /^\s*</.test(sentence);
  return { sentence: page ? "" : sentence.trim().slice(0, 400), code: named(code), type: named(type), noKey, page };
}

function named(value: unknown): string | null {
  if (typeof value === "number") return String(value);
  return typeof value === "string" && value !== "" ? value : null;
}

/** How a 401 reads when the key itself is what Venice turned down. */
const KEY_REFUSED = /^authentication failed|^unauthori[sz]ed|\b(invalid|incorrect|unknown) api key\b/i;

/**
 * A 401 is not always about the key: a model for Pro accounts is refused with
 * one too. Venice gives no code to go by, so its sentence has to be read. A
 * 401 that says nothing is taken at its word.
 */
function keyRefused(status: number, said: Said): boolean {
  return status === 401 && (said.sentence === "" || KEY_REFUSED.test(said.sentence));
}

const NOT_VENICE =
  "A web page came back instead of an answer from Venice. Something on the way may have answered in its place, such as the sign-in page of a network.";

/** What happened, in words of our own, to go before Venice's. */
function leadIn(status: number, said: Said, midStream: boolean): string {
  if (midStream) return "Venice reported an error mid-stream";
  if (status < 300) return said.page ? NOT_VENICE : "Venice answered without the stream that was asked for";
  if (keyRefused(status, said)) return "Venice rejected the API key";
  // The key is fine here, and Venice's sentence says what is not.
  if ((status === 401 || status === 403) && said.sentence) return "Venice refused this request";
  if (status === 402 && said.noKey) return "No API key reached Venice";
  if (status === 402) return "Not enough Venice credit, or the key's spending limit is reached";
  if (status === 429) return "Venice is limiting requests on your account";
  return `Venice returned ${status}`;
}

function describe(status: number, body: string, midStream: boolean): string {
  const said = read(body);
  const lead = leadIn(status, said, midStream);
  return said.sentence ? `${lead}: ${said.sentence}` : lead;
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

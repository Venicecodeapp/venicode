export class VeniceError extends Error {
  override readonly name: string = "VeniceError";
  constructor(message: string, override readonly cause?: unknown) {
    super(message);
  }
}

/** HTTP-level failure with the status we got back. */
export class VeniceHttpError extends VeniceError {
  override readonly name = "VeniceHttpError";
  constructor(readonly status: number, readonly body: string) {
    super(`Venice returned ${status}: ${body.slice(0, 400)}`);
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
    super(`Cannot run ${model} at "${requested}": ${reason}`);
  }
}

export class NotImplementedError extends VeniceError {
  override readonly name = "NotImplementedError";
}

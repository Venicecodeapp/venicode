import { describe, it, expect } from "vitest";
import { VeniceError, VeniceHttpError, VeniceStreamError, keyVerdict } from "../src/errors.js";

/** An error as Venice's error-codes page gives its body. */
const http = (status: number, body: unknown) => new VeniceHttpError(status, typeof body === "string" ? body : JSON.stringify(body));

const noKeySent = {
  x402Version: 2,
  error: "Authentication required",
  accepts: [],
  authOptions: { apiKey: { header: "Authorization: Bearer YOUR_API_KEY" } },
};
const tooLong = {
  message: "Your request exceeds the model's maximum context. Please reduce your prompt or completion length.",
  type: "invalid_request_error",
  param: "messages",
  code: "context_length_exceeded",
};

describe("an error about the key", () => {
  it("is one only when Venice turned the key itself down", () => {
    for (const body of [
      { error: "Authentication failed", venice_request_id: "019ad5f2" },
      { error: "Authentication failed - Pro subscription is inactive. Please upgrade your subscription to continue using the API" },
      // A 401 that says nothing is taken at its word.
      "",
      "<html><body>401</body></html>",
    ]) {
      const err = http(401, body);
      expect(err.isAuth, JSON.stringify(body)).toBe(true);
      expect(keyVerdict(err), JSON.stringify(body)).toBe("wrong-key");
      expect(err.message).toMatch(/^Venice rejected the API key/);
    }
    expect(http(401, { error: "Authentication failed" }).message).toBe("Venice rejected the API key: Authentication failed");
  });

  it("is not one when the key is fine and the request is not allowed", () => {
    const refused: Array<[number, string]> = [
      [401, "This model is only available to Pro users"],
      [403, "This API key is restricted to configured IP addresses, and this request's source IP is not allowed"],
      [403, "The requested model isn't permitted by the API key's privacy setting"],
      [403, "Unauthorized access"],
      [403, "API access has been disabled for this account. Please contact support@venice.ai"],
    ];
    for (const [status, sentence] of refused) {
      const err = http(status, { error: sentence });
      expect(err.isAuth, sentence).toBe(false);
      expect(keyVerdict(err), sentence).toBe("not-allowed");
      // Venice's own sentence, with nothing about the key put in front of it.
      expect(err.message).toBe(`Venice refused this request: ${sentence}`);
    }
  });

  it("keeps the status in a refusal that gives no reason", () => {
    expect(http(403, "<html>Forbidden</html>").message).toBe("Venice returned 403");
    expect(keyVerdict(http(403, ""))).toBe("not-allowed");
  });

  it("says that no key was sent when Venice offers to be paid by the request instead", () => {
    const err = http(402, noKeySent);
    expect(err.isKeyMissing).toBe(true);
    expect(err.message).toBe("No API key reached Venice: Authentication required");
    // There was no key to judge.
    expect(err.isAuth).toBe(false);
    expect(keyVerdict(err)).toBeNull();
  });

  it("still calls an empty balance an empty balance", () => {
    const err = http(402, { error: "Insufficient USD or Diem balance to complete request. Visit https://venice.ai/settings/api to add credits." });
    expect(err.isKeyMissing).toBe(false);
    expect(err.message).toMatch(/^Not enough Venice credit, or the key's spending limit is reached: Insufficient USD or Diem balance/);
    expect(keyVerdict(err)).toBeNull();
  });

  it("says nothing about the key for any other failure", () => {
    for (const err of [http(429, { error: "Rate limit exceeded" }), http(500, { error: "Inference processing failed" }), http(400, { error: tooLong })]) {
      expect(err.isAuth).toBe(false);
      expect(keyVerdict(err)).toBeNull();
    }
    expect(keyVerdict(new VeniceStreamError("cut off"))).toBeNull();
    expect(keyVerdict(new VeniceError("Could not reach Venice"))).toBeNull();
    expect(keyVerdict(new TypeError("fetch failed"))).toBeNull();
    expect(keyVerdict(undefined)).toBeNull();
  });
});

describe("what Venice calls a failure", () => {
  it("is read from a body in OpenAI's shape", () => {
    const err = http(400, { error: tooLong });
    expect(err.code).toBe("context_length_exceeded");
    expect(err.type).toBe("invalid_request_error");
  });

  it("is read from the top of a body that has it there", () => {
    expect(http(413, { code: "PAYLOAD_TOO_LARGE", error: "Request body exceeds the maximum allowed size." }).code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("is null in the usual body, which has only a sentence", () => {
    const err = http(404, { error: "Specified model not found" });
    expect(err.code).toBeNull();
    expect(err.type).toBeNull();
    expect(http(502, "<html>Bad gateway</html>").code).toBeNull();
  });
});

describe("an error sent inside a stream", () => {
  it("keeps its code, its type and the wait it asks for", () => {
    const err = VeniceHttpError.fromEvent({
      error: { message: "The model is currently overloaded.", type: "server_error", code: "model_overloaded", retry_after: 20 },
      venice_request_id: "019ad5f2",
    } as { error: unknown });
    expect(err.midStream).toBe(true);
    expect(err.status).toBe(200);
    expect(err.code).toBe("model_overloaded");
    expect(err.type).toBe("server_error");
    expect(err.retryAfterMs).toBe(20_000);
    expect(err.message).toBe("Venice reported an error mid-stream: The model is currently overloaded.");
    // The whole event is kept, with the request id that support will ask for.
    expect(err.body).toContain("019ad5f2");
  });

  it("asks for no wait when Venice named none", () => {
    expect(VeniceHttpError.fromEvent({ error: { message: "Inference processing failed", type: "server_error" } }).retryAfterMs).toBeNull();
    expect(VeniceHttpError.fromEvent({ error: "upstream overloaded" }).retryAfterMs).toBeNull();
  });

  it("may be a bare sentence", () => {
    const err = VeniceHttpError.fromEvent({ error: "upstream overloaded" });
    expect(err.message).toBe("Venice reported an error mid-stream: upstream overloaded");
    expect(err.code).toBeNull();
    expect(err.isAuth).toBe(false);
    expect(err.isRateLimit).toBe(false);
  });
});

describe("a conversation too long for the model", () => {
  it("is known by its 400", () => {
    expect(http(400, { error: tooLong }).isContextOverflow).toBe(true);
    expect(http(400, { error: "This model's maximum context length is 32768 tokens" }).isContextOverflow).toBe(true);
    expect(http(400, { error: "Invalid request parameters", details: { reasoning_effort: { _errors: ["Invalid enum value"] } } }).isContextOverflow).toBe(false);
    expect(http(404, { error: "Specified model not found" }).isContextOverflow).toBe(false);
  });

  it("is known inside a stream too, where the status was already 200", () => {
    expect(VeniceHttpError.fromEvent({ error: tooLong }).isContextOverflow).toBe(true);
    // Without the code, the type and the sentence together still say it.
    const untagged = { message: "This model's maximum context length is 32768 tokens", type: "invalid_request_error" };
    expect(VeniceHttpError.fromEvent({ error: untagged }).isContextOverflow).toBe(true);
  });

  it("is not read into a server's own failure that happens to mention tokens", () => {
    const err = VeniceHttpError.fromEvent({ error: { message: "Failed while streaming tokens from the provider", type: "server_error" } });
    expect(err.isContextOverflow).toBe(false);
    expect(VeniceHttpError.fromEvent({ error: "context deadline exceeded" }).isContextOverflow).toBe(false);
  });

  it("is not read into a refused request of another kind, whatever else the event holds", () => {
    const event = { error: { message: "tools.0.function.name is not a valid name", type: "invalid_request_error" }, usage: { prompt_tokens: 12 } };
    expect(VeniceHttpError.fromEvent(event).isContextOverflow).toBe(false);
  });
});

describe("a 200 that is not the stream", () => {
  it("is described by the error inside it", () => {
    expect(http(200, { error: "Inference processing failed" }).message).toBe(
      "Venice answered without the stream that was asked for: Inference processing failed",
    );
  });

  it("is called a web page when it is one", () => {
    const err = http(200, "<html><body>Sign in to Wi-Fi</body></html>");
    expect(err.message).toMatch(/^A web page came back instead of an answer from Venice\./);
    expect(err.message).not.toContain("<html>");
    expect(err.body).toContain("Sign in to Wi-Fi");
  });
});

import { describe, it, expect } from "vitest";
import { assertTierSupported, noModelMessage, parseTier, tierBadge, tierRank } from "../src/privacy.js";
import { VeniceClient } from "../src/client.js";
import { PrivacyUnavailableError } from "../src/errors.js";
import type { ModelInfo } from "../src/types.js";

const model = (over: Partial<ModelInfo> = {}): ModelInfo => ({
  id: "test-model",
  contextLength: 128_000,
  privacy: "private",
  supportsE2EE: false,
  supportsTeeAttestation: false,
  supportsFunctionCalling: true,
  traits: [],
  ...over,
});

describe("privacy ladder", () => {
  it("orders tiers weakest to strongest", () => {
    expect(tierRank("open")).toBeLessThan(tierRank("private"));
    expect(tierRank("private")).toBeLessThan(tierRank("tee"));
    expect(tierRank("tee")).toBeLessThan(tierRank("sealed"));
  });

  it("refuses sealed on a model without E2EE — never downgrades", () => {
    expect(() => assertTierSupported("sealed", model({ supportsE2EE: false })))
      .toThrow(PrivacyUnavailableError);
  });

  it("refuses tee on a model without attestation", () => {
    expect(() => assertTierSupported("tee", model({ supportsTeeAttestation: false })))
      .toThrow(PrivacyUnavailableError);
  });

  it("refuses sealed even on an E2EE model while venicode cannot encrypt", () => {
    // The catalogue flag says the model could take an encrypted prompt; it
    // does not encrypt anything. Until the transport exists, sealed sends nothing.
    expect(() => assertTierSupported("sealed", model({ supportsE2EE: true })))
      .toThrow(/not built into venicode yet/);
  });

  it("allows tee on a model with attestation", () => {
    expect(() => assertTierSupported("tee", model({ supportsTeeAttestation: true }))).not.toThrow();
  });

  it("refuses a tier that does not exist instead of skipping every check", () => {
    expect(() => assertTierSupported("Sealed" as never, model({ privacy: "open" })))
      .toThrow(/unknown tier/);
    expect(() => assertTierSupported("tee " as never, model({ privacy: "open" })))
      .toThrow(/unknown tier/);
  });

  it("refuses private on an open-baseline model", () => {
    expect(() => assertTierSupported("private", model({ privacy: "open" })))
      .toThrow(PrivacyUnavailableError);
  });

  it("names the model and the reason, so the error is actionable", () => {
    try {
      assertTierSupported("tee", model({ id: "glm-5-3-flash" }));
      expect.unreachable();
    } catch (err) {
      expect(String(err)).toContain("glm-5-3-flash");
      expect(String(err)).toContain("attestation");
    }
  });

  it("renders a badge for every tier", () => {
    expect(tierBadge("sealed")).toBe("● sealed");
    expect(tierBadge("open")).toBe("○ open");
  });
});

describe("noModelMessage", () => {
  it("says that sealed does not exist yet, not that no model fits", () => {
    expect(noModelMessage("sealed")).toMatch(/^Cannot run at "sealed": .*not built into venicode yet/);
    expect(noModelMessage("tee", 1)).toBe('Venice lists no model at "tee" that can call tools and look at your pictures.');
  });
});

describe("parseTier", () => {
  it("forgives case and surrounding space", () => {
    expect(parseTier(" TEE ")).toBe("tee");
    expect(parseTier("Private")).toBe("private");
  });

  it("refuses anything that is not a tier", () => {
    expect(() => parseTier("secret")).toThrow(PrivacyUnavailableError);
    expect(() => parseTier("")).toThrow(PrivacyUnavailableError);
  });
});

describe("sealed client", () => {
  it("sends nothing, even when verification was skipped", async () => {
    let requests = 0;
    const client = new VeniceClient({
      apiKey: "k",
      tier: "sealed",
      fetchImpl: (async () => {
        requests++;
        return new Response("{}");
      }) as typeof fetch,
    });
    await expect(client.chat({ model: "m", messages: [{ role: "user", content: "secret" }] }))
      .rejects.toThrow(PrivacyUnavailableError);
    expect(requests).toBe(0);
  });

  it("will not construct with an unknown tier", () => {
    expect(() => new VeniceClient({ apiKey: "k", tier: "Sealed" as never })).toThrow(PrivacyUnavailableError);
  });
});

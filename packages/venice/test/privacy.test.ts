import { describe, it, expect } from "vitest";
import { assertTierSupported, tierBadge, tierRank } from "../src/privacy.js";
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

  it("allows sealed when the model supports E2EE", () => {
    expect(() => assertTierSupported("sealed", model({ supportsE2EE: true }))).not.toThrow();
  });

  it("refuses private on an open-baseline model", () => {
    expect(() => assertTierSupported("private", model({ privacy: "open" })))
      .toThrow(PrivacyUnavailableError);
  });

  it("names the model and the reason, so the error is actionable", () => {
    try {
      assertTierSupported("sealed", model({ id: "glm-5-3-flash" }));
      expect.unreachable();
    } catch (err) {
      expect(String(err)).toContain("glm-5-3-flash");
      expect(String(err)).toContain("E2EE");
    }
  });

  it("renders a badge for every tier", () => {
    expect(tierBadge("sealed")).toBe("● sealed");
    expect(tierBadge("open")).toBe("○ open");
  });
});

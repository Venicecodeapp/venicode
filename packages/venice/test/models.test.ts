import { describe, it, expect } from "vitest";
import { parseModels, pickUncensored, pickCodingModel } from "../src/models.js";

const catalogue = {
  data: [
    {
      id: "z-ai-glm-5-3-flash",
      model_spec: {
        privacy: "private",
        availableContextTokens: 1_000_000,
        capabilities: { supportsE2EE: true, supportsTeeAttestation: true, supportsFunctionCalling: true },
        traits: ["default_code"],
      },
    },
    {
      id: "venice-uncensored-1-2",
      model_spec: {
        privacy: "private",
        capabilities: { supportsFunctionCalling: false },
        traits: ["most_uncensored"],
      },
    },
  ],
};

describe("parseModels", () => {
  it("reads capabilities and context length", () => {
    const m = parseModels(catalogue).get("z-ai-glm-5-3-flash")!;
    expect(m.supportsE2EE).toBe(true);
    expect(m.supportsTeeAttestation).toBe(true);
    expect(m.contextLength).toBe(1_000_000);
    expect(m.privacy).toBe("private");
  });

  it("treats a missing privacy flag as unsupported, never as granted", () => {
    const m = parseModels({ data: [{ id: "x", model_spec: {} }] }).get("x")!;
    expect(m.supportsE2EE).toBe(false);
    expect(m.supportsTeeAttestation).toBe(false);
    expect(m.privacy).toBe("open");
  });

  it("survives a renamed or missing model_spec without throwing", () => {
    expect(() => parseModels({ data: [{ id: "y" }] })).not.toThrow();
    expect(parseModels(null).size).toBe(0);
    expect(parseModels({ data: "nope" }).size).toBe(0);
  });

  it("skips rows with no id", () => {
    expect(parseModels({ data: [{ model_spec: {} }] }).size).toBe(0);
  });
});

describe("model selection", () => {
  it("finds the uncensored model by trait, not by hardcoded id", () => {
    const m = pickUncensored(parseModels(catalogue));
    expect(m?.id).toBe("venice-uncensored-1-2");
  });

  it("survives a version bump of the uncensored model id", () => {
    const bumped = { data: [{ id: "venice-uncensored-1-3", model_spec: { traits: ["most_uncensored"] } }] };
    expect(pickUncensored(parseModels(bumped))?.id).toBe("venice-uncensored-1-3");
  });

  it("never picks a model that cannot call tools", () => {
    const m = pickCodingModel(parseModels(catalogue), ["venice-uncensored-1-2"]);
    expect(m?.id).toBe("z-ai-glm-5-3-flash");
  });
});

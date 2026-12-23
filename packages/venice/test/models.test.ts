import { describe, it, expect } from "vitest";
import { effortProblem, parseModels, pickUncensored, pickCodingModel } from "../src/models.js";
import { VeniceHttpError } from "../src/errors.js";
import type { PrivacyTier } from "../src/types.js";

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
    expect(pickCodingModel(parseModels(catalogue), "private")?.id).toBe("z-ai-glm-5-3-flash");
  });
});

describe("the model used when none is named", () => {
  const model = (id: string, privacy: string, spec: object = {}, caps: object = {}) => ({
    id,
    model_spec: { privacy, traits: [], ...spec, capabilities: { supportsFunctionCalling: true, ...caps } },
  });
  const pick = (tier: PrivacyTier, ...data: object[]) => pickCodingModel(parseModels({ data }), tier)?.id ?? null;

  it("meets the tier, even when the catalogue starts with one that does not", () => {
    const rows = [model("gemini", "anonymized"), model("glm", "private"), model("e2ee-glm", "private", {}, { supportsTeeAttestation: true })];
    expect(pick("private", ...rows)).toBe("glm");
    expect(pick("tee", ...rows)).toBe("e2ee-glm");
    expect(pick("open", ...rows)).toBe("gemini");
    expect(pick("private", rows[0]!)).toBeNull();
  });

  it("is Venice's pick for code, then one tuned for code, then any", () => {
    const plain = model("plain", "private");
    const tuned = model("tuned", "private", {}, { optimizedForCode: true });
    const chosen = model("chosen", "private", { traits: ["default_code"] });
    expect(pick("private", plain, tuned, chosen)).toBe("chosen");
    expect(pick("private", plain, tuned)).toBe("tuned");
    expect(pick("private", plain)).toBe("plain");
  });

  it("is not offline, nor about to be removed unless nothing else is left", () => {
    const going = model("going", "private", { traits: ["default_code"], deprecation: { date: "2026-12-28" } });
    expect(pick("private", going, model("stays", "private"))).toBe("stays");
    expect(pick("private", going)).toBe("going");
    expect(pick("private", model("down", "private", { offline: true }))).toBeNull();
  });
});

describe("pictures", () => {
  const model = (id: string, capabilities: object, traits: string[] = []) => ({
    id,
    model_spec: { privacy: "private", traits, capabilities: { supportsFunctionCalling: true, ...capabilities } },
  });
  const models = parseModels({
    data: [
      model("blind", {}, ["default_code"]),
      model("one", { supportsVision: true }),
      model("ten", { supportsVision: true, supportsMultipleImages: true, maxImages: 10 }),
    ],
  });

  it("are counted per model: none, one unless it says more, or as many as it says", () => {
    expect(["blind", "one", "ten"].map((id) => models.get(id)!.maxImages)).toEqual([0, 1, 10]);
  });

  it("decide which model is picked when there are some", () => {
    const pick = (images?: number) => pickCodingModel(models, "private", { images })?.id;
    expect([pick(), pick(1), pick(3), pick(11)]).toEqual(["blind", "one", "ten", undefined]);
  });
});

describe("effort", () => {
  const spec = (capabilities: object) => ({ model_spec: { capabilities } });
  const models = parseModels({
    data: [
      { id: "thinks", ...spec({ supportsReasoningEffort: true, reasoningEffortOptions: ["low", "high"] }) },
      { id: "does-not", ...spec({ reasoningEffortOptions: ["low"] }) },
    ],
  });

  it("is only what the catalogue says the model takes", () => {
    expect(models.get("thinks")!.efforts).toEqual(["low", "high"]);
    expect(models.get("does-not")!.efforts).toEqual([]);
    expect(effortProblem(models.get("thinks"), "high")).toBeNull();
    expect(effortProblem(models.get("thinks"), "max")).toContain("It takes: low, high.");
    expect(effortProblem(models.get("does-not"), "low")).toContain("no effort setting");
  });
});

describe("what Venice says was wrong with a request", () => {
  const said = (body: object) => new VeniceHttpError(400, JSON.stringify(body)).message;

  it("names the field, in both of the shapes it comes in", () => {
    expect(said({ error: "Invalid request", details: { _errors: [], messages: { "0": { content: { _errors: ["is required"] } } } } }))
      .toContain("Invalid request (messages.0.content: is required)");
    expect(said({ error: "Invalid request.", issues: [{ path: ["reasoning_effort"], message: "unknown value" }] }))
      .toContain("Invalid request (reasoning_effort: unknown value)");
  });

  it("is left alone when there is nothing to add", () => {
    expect(said({ error: "Model not found" })).toContain("Model not found");
    expect(said({ error: "x", details: null, issues: [null, {}] })).not.toContain("(");
  });
});

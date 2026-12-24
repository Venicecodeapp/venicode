import { codingModels, meetsTier, tierBadge, TIERS, type ModelInfo, type PrivacyTier } from "@venicode/venice";

/** The strongest tier that can be used today and that the model meets. */
export function bestTier(model: ModelInfo): PrivacyTier {
  return TIERS.findLast((tier) => tier !== "sealed" && meetsTier(tier, model)) ?? "open";
}

/**
 * The list behind --models and /models: what there is to code with, what it
 * costs, and how private it is. The last one decides whether it may be used
 * at all, so models that fall short of the tier say so.
 */
export function describeModels(
  models: Map<string, ModelInfo>,
  tier: PrivacyTier,
  { current, most = Infinity }: { current?: string; most?: number } = {},
): string {
  const all = codingModels(models);
  if (all.length === 0) return "Venice lists no model for code right now.";
  const meeting = all.filter((m) => meetsTier(tier, m));
  const falling = all.filter((m) => !meetsTier(tier, m));
  const usable = meeting.slice(0, most);
  const others = falling.slice(0, most);
  const left = all.length - usable.length - others.length;
  const width = Math.max(...[...usable, ...others].map((m) => m.id.length)) + 2;

  const row = (m: ModelInfo): string =>
    [
      `${m.id === current ? "›" : " "} ${m.id.padEnd(width)}`,
      tierBadge(bestTier(m)).padEnd(11),
      window(m.contextLength).padEnd(7),
      price(m).padEnd(16),
      m.efforts?.length ? `effort ${m.efforts.join("|")}` : "",
    ].join("").trimEnd();

  const lines = [`  ${"model".padEnd(width)}${"privacy".padEnd(11)}${"window".padEnd(7)}in / out, per million tokens`];
  lines.push(...usable.map(row));
  if (others.length > 0) lines.push("", `Not at "${tier}":`, ...others.map(row));
  if (left > 0) lines.push("", `${left} more: venicode --models shows all of them.`);
  lines.push("", "Only models that Venice marks as good for code are listed. Others that can call tools work too.");
  return lines.join("\n");
}

export function window(tokens: number | null): string {
  if (tokens === null) return "?";
  return tokens >= 1_000_000 ? `${+(tokens / 1_000_000).toFixed(1)}M` : `${Math.round(tokens / 1000)}k`;
}

function price(model: ModelInfo): string {
  return model.price ? `$${model.price.input} / $${model.price.output}` : "no price";
}

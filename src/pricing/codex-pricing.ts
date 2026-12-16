import type { CodexTier } from "./codex-log-reader";
import { calculateCostBreakdown, type CostBreakdown, type ModelPricing } from "./cost-calculator";

export function codexPricingModel(model: string): string {
  if (model === "gpt-5.3-codex") return "gpt-5.2-codex";
  if (model === "gpt-5-codex-mini") return "gpt-5.1-codex-mini";
  return model;
}

export function storedCodexTier(version?: string): CodexTier | undefined {
  if (version?.endsWith(";speed=flex")) return "flex";
  if (version?.endsWith(";speed=fast")) return "fast";
  if (version?.endsWith(";speed=standard")) return "standard";
  return undefined;
}

/** All input components here are disjoint, as in the portable event format. */
export function codexBreakdown(
  tokens: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number },
  pricing: ModelPricing,
  speed: CodexTier,
): CostBreakdown | null {
  const flex = pricing.provider_specific_entry?.flex;
  if (speed === "flex" && !(typeof flex === "number" && Number.isFinite(flex) && flex > 0)) return null;
  const costs = calculateCostBreakdown({
    input_tokens: tokens.inputTokens,
    output_tokens: tokens.outputTokens,
    cache_read_input_tokens: tokens.cacheReadTokens,
    cache_creation_input_tokens: tokens.cacheCreationTokens,
    speed: speed === "flex" ? "standard" : speed,
  }, {
    ...pricing,
    cache_read_input_token_cost: pricing.cache_read_input_token_cost ?? pricing.input_cost_per_token,
    cache_creation_input_token_cost: pricing.cache_creation_input_token_cost ?? pricing.input_cost_per_token,
    provider_specific_entry: { fast: pricing.provider_specific_entry?.fast ?? 2 },
  });
  if (speed === "flex" && flex) {
    costs.inputCostUSD *= flex;
    costs.outputCostUSD *= flex;
    costs.cacheCreationCostUSD *= flex;
    costs.cacheReadCostUSD *= flex;
  }
  return costs;
}

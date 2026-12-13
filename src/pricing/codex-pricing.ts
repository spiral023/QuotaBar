import { calculateCostBreakdown, type CostBreakdown, type ModelPricing } from "./cost-calculator";

export function codexPricingModel(model: string): string {
  if (model === "gpt-5.3-codex") return "gpt-5.2-codex";
  if (model === "gpt-5-codex-mini") return "gpt-5.1-codex-mini";
  return model;
}

/** All input components here are disjoint, as in the portable event format. */
export function codexBreakdown(
  tokens: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number },
  pricing: ModelPricing,
  speed: "standard" | "fast",
): CostBreakdown {
  return calculateCostBreakdown({
    input_tokens: tokens.inputTokens,
    output_tokens: tokens.outputTokens,
    cache_read_input_tokens: tokens.cacheReadTokens,
    cache_creation_input_tokens: tokens.cacheCreationTokens,
    speed,
  }, {
    ...pricing,
    cache_read_input_token_cost: pricing.cache_read_input_token_cost ?? pricing.input_cost_per_token,
    cache_creation_input_token_cost: pricing.cache_creation_input_token_cost ?? pricing.input_cost_per_token,
    provider_specific_entry: { fast: pricing.provider_specific_entry?.fast ?? 2 },
  });
}

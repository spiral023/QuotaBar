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

// Standard and Flex use whole-request long rates. Include cached input in
// the threshold, but charge each of the disjoint categories only once.
// https://developers.openai.com/api/docs/pricing
const LONG_CONTEXT = new Set([
  "gpt-5.4", "gpt-5.4-pro", "gpt-5.5", "gpt-5.5-pro", "gpt-5.6", "gpt-5.6-sol", "gpt-5.6-terra",
  "gpt-5.6-luna", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-6.1-sol", "gpt-6.1-terra",
  "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra",
]);

function requestRates(key: string, rates: ModelPricing, context: number, speed: CodexTier, when?: string): ModelPricing | null {
  const listed = rates.input_cost_per_token_above_272k_tokens !== undefined;
  if (!listed && !LONG_CONTEXT.has(key)) return rates;
  const long = context > 272_000;
  // OpenAI's August 5, 2026 API changelog introduced long Fast requests
  // for the 5.6 family. A missing Fast rate is not a Standard price.
  if (speed === "fast" && long && !listed && !key.startsWith("gpt-6")) {
    if (!key.startsWith("gpt-5.6") || (when && Date.parse(when) < Date.UTC(2026, 7, 5))) return null;
  }
  const rate = (base: number | undefined, override: number | undefined, factor = 2) =>
    long ? override ?? (base === undefined ? undefined : base * factor) : base;
  return {
    input_cost_per_token: rate(rates.input_cost_per_token, rates.input_cost_per_token_above_272k_tokens),
    output_cost_per_token: rate(rates.output_cost_per_token, rates.output_cost_per_token_above_272k_tokens, 1.5),
    cache_read_input_token_cost: rate(rates.cache_read_input_token_cost, rates.cache_read_input_token_cost_above_272k_tokens),
    cache_creation_input_token_cost: rate(rates.cache_creation_input_token_cost, rates.cache_creation_input_token_cost_above_272k_tokens),
    provider_specific_entry: rates.provider_specific_entry,
  };
}

/** All input components here are disjoint, as in the portable event format. */
export function codexBreakdown(
  tokens: { model?: string; occurredAt?: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number },
  pricing: ModelPricing,
  speed: CodexTier,
): CostBreakdown | null {
  const key = tokens.model?.toLowerCase().replace(/^openai\//, "").replace(/-20\d\d-\d\d-\d\d$/, "") ?? "";
  const rates = requestRates(key, pricing, tokens.inputTokens + tokens.cacheReadTokens + tokens.cacheCreationTokens, speed, tokens.occurredAt);
  if (!rates) return null;
  pricing = rates;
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
    provider_specific_entry: { fast: pricing.provider_specific_entry?.fast ?? (key === "gpt-5.5" ? 2.5 : 2) },
  });
  if (speed === "flex" && flex) {
    costs.inputCostUSD *= flex;
    costs.outputCostUSD *= flex;
    costs.cacheCreationCostUSD *= flex;
    costs.cacheReadCostUSD *= flex;
  }
  return costs;
}

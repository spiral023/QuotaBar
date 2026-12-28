export interface ModelPricing {
  input_cost_per_token?: number;
  output_cost_per_token?: number;
  cache_creation_input_token_cost?: number;
  cache_creation_input_token_cost_above_1hr?: number;
  cache_creation_input_token_cost_above_1hr_above_200k_tokens?: number;
  input_cost_per_token_above_100k_tokens?: number;
  output_cost_per_token_above_100k_tokens?: number;
  cache_creation_input_token_cost_above_100k_tokens?: number;
  cache_read_input_token_cost_above_100k_tokens?: number;
  cache_creation_input_token_cost_above_1hr_above_100k_tokens?: number;
  input_cost_per_token_above_272k_tokens?: number;
  output_cost_per_token_above_272k_tokens?: number;
  cache_creation_input_token_cost_above_272k_tokens?: number;
  cache_read_input_token_cost_above_272k_tokens?: number;
  cache_read_input_token_cost?: number;
  input_cost_per_token_above_200k_tokens?: number;
  output_cost_per_token_above_200k_tokens?: number;
  cache_creation_input_token_cost_above_200k_tokens?: number;
  cache_read_input_token_cost_above_200k_tokens?: number;
  provider_specific_entry?: { fast?: number; flex?: number };
}

export interface TokenCounts {
  model?: string;
  timestamp?: string;
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number;
  cache_creation_1h_input_tokens?: number;
  cache_read_input_tokens?: number;
  speed?: "standard" | "fast";
}

const TIERED_THRESHOLD = 200_000;

export function calculateTieredCost(
  totalTokens: number | undefined,
  basePrice: number | undefined,
  tieredPrice: number | undefined,
): number {
  if (totalTokens == null || totalTokens <= 0) return 0;
  if (totalTokens > TIERED_THRESHOLD && tieredPrice != null) {
    const belowCost = basePrice != null ? TIERED_THRESHOLD * basePrice : 0;
    return belowCost + (totalTokens - TIERED_THRESHOLD) * tieredPrice;
  }
  if (basePrice != null) return totalTokens * basePrice;
  return 0;
}

export interface CostBreakdown {
  inputCostUSD: number;
  outputCostUSD: number;
  cacheCreationCostUSD: number;
  cacheReadCostUSD: number;
}

// https://platform.claude.com/docs/en/about-claude/pricing
// https://platform.claude.com/docs/en/release-notes/overview (March 13, 2026)
const STANDARD_46_CONTEXT = Date.UTC(2026, 2, 13);

function claudeRates(tokens: TokenCounts, pricing: ModelPricing, context: number): ModelPricing {
  const model = tokens.model?.toLowerCase().replace(/^anthropic\//, "").replace(/-20\d{6}$/, "");
  if (!model?.startsWith("claude-")) return pricing;
  const input = pricing.input_cost_per_token;
  const output = pricing.output_cost_per_token;
  const write = pricing.cache_creation_input_token_cost ?? (input === undefined ? undefined : input * 1.25);
  const read = pricing.cache_read_input_token_cost;
  const hour = pricing.cache_creation_input_token_cost_above_1hr;
  const is46 = /^claude-(?:sonnet|opus)-4-6$/.test(model);
  const premium46 = is46 && tokens.speed !== "fast" && context > 200_000
    && tokens.timestamp !== undefined && Date.parse(tokens.timestamp) < STANDARD_46_CONTEXT;
  const haiku = model === "claude-haiku-5-5";
  const high = haiku && context > 100_000;
  const flat = haiku || is46 || /^claude-(?:haiku|sonnet|opus|fable)-(?:4-[789]|[5-9])(?:-|$)/.test(model);
  if (!flat) return { ...pricing, cache_creation_input_token_cost: write };
  const choose = (base: number | undefined, over100: number | undefined, over200: number | undefined, factor = 2) => {
    if (high) return over100 ?? (base === undefined ? undefined : 5 * base);
    if (premium46) return over200 ?? (base === undefined ? undefined : factor * base);
    return base;
  };
  return {
    input_cost_per_token: choose(input, pricing.input_cost_per_token_above_100k_tokens, pricing.input_cost_per_token_above_200k_tokens),
    output_cost_per_token: choose(output, pricing.output_cost_per_token_above_100k_tokens, pricing.output_cost_per_token_above_200k_tokens, 1.5),
    cache_creation_input_token_cost: choose(write, pricing.cache_creation_input_token_cost_above_100k_tokens, pricing.cache_creation_input_token_cost_above_200k_tokens),
    cache_read_input_token_cost: choose(read, pricing.cache_read_input_token_cost_above_100k_tokens, pricing.cache_read_input_token_cost_above_200k_tokens),
    cache_creation_input_token_cost_above_1hr: choose(hour, pricing.cache_creation_input_token_cost_above_1hr_above_100k_tokens,
      pricing.cache_creation_input_token_cost_above_1hr_above_200k_tokens),
    provider_specific_entry: pricing.provider_specific_entry,
  };
}

/** Select rates per request before summing disjoint components. */
export function calculateCostBreakdown(tokens: TokenCounts, pricing: ModelPricing): CostBreakdown {
  const totalInputContext =
    (tokens.input_tokens ?? 0) +
    (tokens.cache_creation_input_tokens ?? 0) +
    (tokens.cache_read_input_tokens ?? 0);
  pricing = claudeRates(tokens, pricing, totalInputContext);
  const useAbove200k = totalInputContext > TIERED_THRESHOLD;
  const price = (base: number | undefined, tiered: number | undefined): number | undefined =>
    useAbove200k && tiered != null ? tiered : base;
  const cost = (count: number | undefined, rate: number | undefined): number =>
    count != null && count > 0 && rate != null ? count * rate : 0;

  const inputCost = cost(tokens.input_tokens, price(
    pricing.input_cost_per_token,
    pricing.input_cost_per_token_above_200k_tokens,
  ));
  const outputCost = cost(tokens.output_tokens, price(
    pricing.output_cost_per_token,
    pricing.output_cost_per_token_above_200k_tokens,
  ));
  const writes = tokens.cache_creation_input_tokens ?? 0;
  const oneHour = Math.max(0, Math.min(writes, tokens.cache_creation_1h_input_tokens ?? 0));
  const shortRate = price(
    pricing.cache_creation_input_token_cost,
    pricing.cache_creation_input_token_cost_above_200k_tokens,
  );
  const inputRate = price(pricing.input_cost_per_token, pricing.input_cost_per_token_above_200k_tokens);
  const longRate = (useAbove200k && pricing.input_cost_per_token_above_200k_tokens !== undefined
    ? pricing.cache_creation_input_token_cost_above_1hr_above_200k_tokens : pricing.cache_creation_input_token_cost_above_1hr)
    ?? (inputRate === undefined ? shortRate : 2 * inputRate);
  const cacheCreationCost = cost(writes - oneHour, shortRate) + cost(oneHour, longRate);
  const cacheReadCost = cost(tokens.cache_read_input_tokens, price(
    pricing.cache_read_input_token_cost,
    pricing.cache_read_input_token_cost_above_200k_tokens,
  ));
  const multiplier = tokens.speed === "fast" ? (pricing.provider_specific_entry?.fast ?? 1) : 1;
  return {
    inputCostUSD: inputCost * multiplier,
    outputCostUSD: outputCost * multiplier,
    cacheCreationCostUSD: cacheCreationCost * multiplier,
    cacheReadCostUSD: cacheReadCost * multiplier,
  };
}

export function sumBreakdown(b: CostBreakdown): number {
  return b.inputCostUSD + b.outputCostUSD + b.cacheCreationCostUSD + b.cacheReadCostUSD;
}

export const ZERO_BREAKDOWN: CostBreakdown = {
  inputCostUSD: 0, outputCostUSD: 0, cacheCreationCostUSD: 0, cacheReadCostUSD: 0,
};

/**
 * Skaliert eine rate-basierte Zerlegung so, dass ihre Summe exakt `actualTotal`
 * ergibt. Nötig, wenn der maßgebliche Tageswert teils aus Quell-Kosten (ohne
 * Typ-Aufschlüsselung) stammt: die Aufteilung folgt den Listenpreisen, die Summe
 * bleibt der echte Wert. Bei rein berechneten Kosten ist der Faktor 1 → exakt.
 */
export function scaleBreakdownTo(breakdown: CostBreakdown, actualTotal: number): CostBreakdown {
  const rateTotal = sumBreakdown(breakdown);
  if (rateTotal <= 0) return { ...ZERO_BREAKDOWN };
  const f = actualTotal / rateTotal;
  return {
    inputCostUSD: breakdown.inputCostUSD * f,
    outputCostUSD: breakdown.outputCostUSD * f,
    cacheCreationCostUSD: breakdown.cacheCreationCostUSD * f,
    cacheReadCostUSD: breakdown.cacheReadCostUSD * f,
  };
}

export function calculateCostFromTokens(tokens: TokenCounts, pricing: ModelPricing): number {
  return sumBreakdown(calculateCostBreakdown(tokens, pricing));
}

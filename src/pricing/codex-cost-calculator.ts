import { type CodexTier, type CodexTokenEvent } from "./codex-log-reader";
import { readCodexProfile } from "./codex-profile";
import { resolveUsagePrices, type HistoricalPricingResolver } from "./historical-pricing-resolver";
import { type CostBreakdown, sumBreakdown } from "./cost-calculator";

import { codexBreakdown, codexPricingModel } from "./codex-pricing";

export async function calculateCodexApiCostBreakdown(
  events: CodexTokenEvent[],
  pricing: HistoricalPricingResolver,
  speedTier: CodexTier,
): Promise<CostBreakdown> {
  return (await calculateCodexUsageCost(events, pricing, speedTier)).breakdown;
}

export async function calculateCodexUsageCost(
  events: CodexTokenEvent[],
  pricing: Pick<HistoricalPricingResolver, "getModelPricingBatch">,
  speedTier: CodexTier,
) {
  const { rates, missing } = await resolveUsagePrices(events, pricing, event => codexPricingModel(event.model));
  const gaps = new Set(missing);
  const total = { inputCostUSD: 0, outputCostUSD: 0, cacheCreationCostUSD: 0, cacheReadCostUSD: 0 };
  for (const [index, event] of events.entries()) {
    const rate = rates[index];
    if (!rate) continue;
    const cost = codexBreakdown({
      model: event.model,
      occurredAt: event.timestamp,
      inputTokens: Math.max(0, event.inputTokens - event.cachedInputTokens - (event.cacheCreationTokens ?? 0)),
      outputTokens: event.outputTokens,
      cacheCreationTokens: event.cacheCreationTokens ?? 0,
      cacheReadTokens: event.cachedInputTokens,
    }, rate, event.speed ?? speedTier);
    if (!cost) {
      gaps.add(codexPricingModel(event.model));
      continue;
    }
    total.inputCostUSD += cost.inputCostUSD;
    total.outputCostUSD += cost.outputCostUSD;
    total.cacheReadCostUSD += cost.cacheReadCostUSD;
    total.cacheCreationCostUSD += cost.cacheCreationCostUSD;
  }
  return { apiCostUSD: sumBreakdown(total), missingPricingModels: [...gaps], breakdown: total };
}

export async function calculateCodexApiCost(
  events: CodexTokenEvent[],
  pricing: HistoricalPricingResolver,
  speedTier: CodexTier,
): Promise<number> {
  return (await calculateCodexUsageCost(events, pricing, speedTier)).apiCostUSD;
}

/** Standalone coverage query for callers that do not need totals. */
export async function findUnpricedCodexModels(
  events: CodexTokenEvent[],
  pricing: HistoricalPricingResolver,
): Promise<string[]> {
  return (await calculateCodexUsageCost(events, pricing, "standard")).missingPricingModels;
}

export async function readCodexSpeedTier(configPath: string): Promise<CodexTier> {
  return (await readCodexProfile(configPath))?.speed ?? "standard";
}

export async function readCodexSpeedTierFromPaths(configPaths: string[]): Promise<CodexTier> {
  for (const configPath of configPaths) {
    const tier = await readCodexSpeedTier(configPath);
    if (tier !== "standard") return tier;
  }
  return "standard";
}

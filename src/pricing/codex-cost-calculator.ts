import fs from "node:fs/promises";
import type { CodexTokenEvent } from "./codex-log-reader";
import { resolveUsagePrices, type HistoricalPricingResolver } from "./historical-pricing-resolver";
import { type CostBreakdown, sumBreakdown } from "./cost-calculator";

import { codexBreakdown, codexPricingModel } from "./codex-pricing";

export async function calculateCodexApiCostBreakdown(
  events: CodexTokenEvent[],
  pricing: HistoricalPricingResolver,
  speedTier: "standard" | "fast",
): Promise<CostBreakdown> {
  return (await calculateCodexUsageCost(events, pricing, speedTier)).breakdown;
}

export async function calculateCodexUsageCost(
  events: CodexTokenEvent[],
  pricing: Pick<HistoricalPricingResolver, "getModelPricingBatch">,
  speedTier: "standard" | "fast",
) {
  const { rates, missing } = await resolveUsagePrices(events, pricing, event => codexPricingModel(event.model));
  const total = { inputCostUSD: 0, outputCostUSD: 0, cacheCreationCostUSD: 0, cacheReadCostUSD: 0 };
  for (const [index, event] of events.entries()) {
    const rate = rates[index];
    if (!rate) continue;
    const cost = codexBreakdown({
      inputTokens: Math.max(0, event.inputTokens - event.cachedInputTokens - (event.cacheCreationTokens ?? 0)),
      outputTokens: event.outputTokens,
      cacheCreationTokens: event.cacheCreationTokens ?? 0,
      cacheReadTokens: event.cachedInputTokens,
    }, rate, event.speed ?? speedTier);
    total.inputCostUSD += cost.inputCostUSD;
    total.outputCostUSD += cost.outputCostUSD;
    total.cacheReadCostUSD += cost.cacheReadCostUSD;
    total.cacheCreationCostUSD += cost.cacheCreationCostUSD;
  }
  return { apiCostUSD: sumBreakdown(total), missingPricingModels: missing, breakdown: total };
}

export async function calculateCodexApiCost(
  events: CodexTokenEvent[],
  pricing: HistoricalPricingResolver,
  speedTier: "standard" | "fast",
): Promise<number> {
  return (await calculateCodexUsageCost(events, pricing, speedTier)).apiCostUSD;
}

/** Standalone coverage query for callers that do not need totals. */
export async function findUnpricedCodexModels(
  events: CodexTokenEvent[],
  pricing: HistoricalPricingResolver,
): Promise<string[]> {
  const { missing } = await resolveUsagePrices(events, pricing, event => codexPricingModel(event.model));
  return missing;
}

export async function readCodexSpeedTier(configPath: string): Promise<"standard" | "fast"> {
  try {
    const content = await fs.readFile(configPath, "utf8");
    const match = /^service_tier\s*=\s*["']?([\w-]+)["']?/m.exec(content);
    if (match) {
      const tier = match[1].toLowerCase();
      if (tier === "priority" || tier === "fast") return "fast";
    }
  } catch {
    // config not found or not readable — default to standard
  }
  return "standard";
}

export async function readCodexSpeedTierFromPaths(configPaths: string[]): Promise<"standard" | "fast"> {
  for (const configPath of configPaths) {
    if ((await readCodexSpeedTier(configPath)) === "fast") return "fast";
  }
  return "standard";
}

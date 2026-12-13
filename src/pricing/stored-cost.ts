import type { CostComponents } from "../reports/types";
import { ZERO_BREAKDOWN } from "./cost-calculator";

/** Derived rows retain a coverage flag even when their known costs add up to zero. */
export const PARTIAL_PRICING = "partial-pricing";

export function lacksStoredPrice(item: CostComponents & {
  pricingVersion?: string; partialPricing?: boolean; costUSD?: number; inputTokens: number; outputTokens: number;
  cacheReadTokens?: number; cacheCreationTokens?: number;
}): boolean {
  if (item.partialPricing || item.pricingVersion === PARTIAL_PRICING || item.pricingVersion === "unpriced-model") return true;
  if (item.costUSD !== undefined) return false;
  return (item.inputTokens > 0 && item.inputCostUSD === undefined)
    || (item.outputTokens > 0 && item.outputCostUSD === undefined)
    || ((item.cacheReadTokens ?? 0) > 0 && item.cacheReadCostUSD === undefined)
    || ((item.cacheCreationTokens ?? 0) > 0 && item.cacheCreationCostUSD === undefined);
}

export function reconcileStoredCost(item: CostComponents & { costUSD?: number }): {
  costUSD: number;
  inputCostUSD: number;
  outputCostUSD: number;
  cacheCreationCostUSD: number;
  cacheReadCostUSD: number;
} {
  const input = Math.max(0, item.inputCostUSD ?? 0);
  const output = Math.max(0, item.outputCostUSD ?? 0);
  const creation = Math.max(0, item.cacheCreationCostUSD ?? 0);
  const read = Math.max(0, item.cacheReadCostUSD ?? 0);
  const componentSum = input + output + creation + read;
  const total = Math.max(0, item.costUSD ?? componentSum);
  if (total === 0) {
    return { costUSD: 0, ...ZERO_BREAKDOWN };
  }
  if (componentSum === 0) {
    return { costUSD: total, ...ZERO_BREAKDOWN, outputCostUSD: total };
  }
  if (componentSum === total) {
    return {
      costUSD: total,
      inputCostUSD: input,
      outputCostUSD: output,
      cacheCreationCostUSD: creation,
      cacheReadCostUSD: read,
    };
  }
  if (componentSum > total) {
    const scale = total / componentSum;
    const inputCostUSD = input * scale;
    const outputCostUSD = output * scale;
    const cacheCreationCostUSD = creation * scale;
    const cacheReadCostUSD = Math.max(0, total - inputCostUSD - outputCostUSD - cacheCreationCostUSD);
    return { costUSD: total, inputCostUSD, outputCostUSD, cacheCreationCostUSD, cacheReadCostUSD };
  }
  const inputCostUSD = input;
  const cacheCreationCostUSD = creation;
  const cacheReadCostUSD = read;
  const outputCostUSD = Math.max(0, total - inputCostUSD - cacheCreationCostUSD - cacheReadCostUSD);
  return { costUSD: total, inputCostUSD, outputCostUSD, cacheCreationCostUSD, cacheReadCostUSD };
}

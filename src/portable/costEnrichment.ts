import {
  scaleBreakdownTo,
  sumBreakdown,
  type CostBreakdown,
} from "../pricing/cost-calculator";
import type { CodexTier } from "../pricing/codex-log-reader";
import { codexPricingModel, storedCodexTier } from "../pricing/codex-pricing";
import { costForUsage } from "../pricing/portableCost";
import type { VersionedModelPricing } from "../pricing/historical-pricing-resolver";
import type { PortableUsageEvent } from "./types";

export interface PortablePricingResolver {
  getModelPricingBatch(
    modelName: string,
    eventTimestamps: readonly string[],
  ): Promise<(VersionedModelPricing | null)[]>;
}

export const PORTABLE_COST_ENRICHMENT_VERSION = 1 as const;

/**
 * Models with no published price and no known underlying model. When the price
 * lookup finds nothing for them they are booked at zero on purpose; left
 * unpriced, they kept the cost-enrichment repair open forever.
 */
function isDeliberatelyUnpriced(event: PortableUsageEvent): boolean {
  if (event.provider === "codex") return event.model === "codex-auto-review";
  // Antigravity routes proxied through CLIProxyAPI carry an "ag-" prefix.
  return event.model.startsWith("ag-");
}

/** Marks costs that are zero because the event has no tokens, not because a price was found. */
export const ZERO_TOKEN_PRICING_VERSION = "zero-tokens";
/** Marks costs that are zero because the model is deliberately booked without a price. */
export const ZERO_PRICED_MODEL_PRICING_VERSION = "unpriced-model";

export async function enrichPortableEventCosts(
  events: readonly PortableUsageEvent[],
  pricingResolver: PortablePricingResolver,
  codexSpeed: CodexTier,
): Promise<PortableUsageEvent[]> {
  const result = [...events];
  const groups = new Map<string, { model: string; indexes: number[] }>();
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event.source === "legacy-reconciliation" || hasCompleteStoredCost(event)) continue;
    // Claude Code logs API errors and "No response requested." as <synthetic>
    // messages with zero tokens. No price exists for them, and none is needed;
    // leaving them unpriced kept their whole source file permanently unresolved.
    if (hasNoTokens(event) && (event.costUSD ?? 0) === 0) {
      result[index] = zeroCost(event, ZERO_TOKEN_PRICING_VERSION);
      continue;
    }
    // A recorded zero is authoritative. Looking up an unavailable rate here
    // could turn a free request into a pricing gap or an endless retry.
    if (event.source === "claude-log" && event.costUSD === 0
      && (event.pricingVersion === undefined || event.pricingVersion.startsWith("pending;"))) {
      result[index] = zeroCost(event, "recorded-zero");
      continue;
    }
    const model = event.provider === "codex" ? codexPricingModel(event.model) : event.model;
    const key = JSON.stringify([event.provider, model]);
    const group = groups.get(key) ?? { model, indexes: [] };
    group.indexes.push(index);
    groups.set(key, group);
  }

  await Promise.all([...groups.values()].map(async ({ model, indexes }) => {
    const resolved = await pricingResolver.getModelPricingBatch(
      model,
      indexes.map((index) => events[index].occurredAt),
    );
    for (let offset = 0; offset < indexes.length; offset += 1) {
      const index = indexes[offset];
      const event = events[index];
      const price = resolved[offset];
      if (!price) {
        if (isDeliberatelyUnpriced(event) && (event.costUSD ?? 0) === 0) {
          result[index] = zeroCost(event, ZERO_PRICED_MODEL_PRICING_VERSION);
        }
        continue;
      }
      const recorded = event.pricingVersion === "pending;speed=fast" ? "fast"
        : event.pricingVersion === "pending;speed=standard" ? "standard" : undefined;
      const speed = event.provider === "codex"
        ? storedCodexTier(event.pricingVersion) ?? codexSpeed
        : recorded ?? "standard";
      const calculated = costForUsage(event, price.pricing, speed);
      if (!calculated) continue;
      const components = event.costUSD === undefined
        ? calculated
        : authoritativeComponents(calculated, event.costUSD);
      const via = event.provider === "codex" ? /^pending(;via=(?:profile|config));/.exec(event.pricingVersion ?? "")?.[1] ?? "" : "";
      result[index] = {
        ...event,
        costUSD: event.costUSD ?? sumBreakdown(components),
        ...(event.costUSD === undefined && price.origin ? {
          priceOrigin: model !== event.model || event.modelOrigin === "assumed" ? "estimated" as const : price.origin,
        } : {}),
        ...(!event.tierOrigin && !storedCodexTier(event.pricingVersion) ? { tierOrigin: "default" as const } : {}),
        ...components,
        pricingVersion: event.provider === "codex" || recorded
          ? `${price.pricingVersion}${via};speed=${speed}`
          : price.pricingVersion,
      };
    }
  }));
  return result;
}

function authoritativeComponents(calculated: CostBreakdown, costUSD: number): CostBreakdown {
  if (costUSD > 0 && sumBreakdown(calculated) === 0) {
    return {
      inputCostUSD: 0,
      outputCostUSD: costUSD,
      cacheCreationCostUSD: 0,
      cacheReadCostUSD: 0,
    };
  }
  return scaleBreakdownTo(calculated, costUSD);
}

function zeroCost(event: PortableUsageEvent, pricingVersion: string): PortableUsageEvent {
  return {
    ...event,
    costUSD: 0,
    inputCostUSD: 0,
    outputCostUSD: 0,
    cacheCreationCostUSD: 0,
    cacheReadCostUSD: 0,
    pricingVersion,
  };
}

function hasNoTokens(event: PortableUsageEvent): boolean {
  return event.inputTokens === 0
    && event.outputTokens === 0
    && event.cacheCreationTokens === 0
    && event.cacheReadTokens === 0
    && event.reasoningOutputTokens === 0;
}

function hasCompleteStoredCost(event: PortableUsageEvent): boolean {
  return event.costUSD !== undefined
    && event.inputCostUSD !== undefined
    && event.outputCostUSD !== undefined
    && event.cacheCreationCostUSD !== undefined
    && event.cacheReadCostUSD !== undefined
    && event.pricingVersion !== undefined;
}

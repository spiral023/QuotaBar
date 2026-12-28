import type { PortableUsageEvent } from "../portable/types";
import type { CodexTier } from "./codex-log-reader";
import { codexBreakdown } from "./codex-pricing";
import { calculateCostBreakdown, type ModelPricing } from "./cost-calculator";
export { readVerifiedRates } from "./historical-pricing-resolver";

/** Calculate each request before summing. Long-context prices and cache tiers depend on that request. */
export function costForUsage(event: PortableUsageEvent, price: ModelPricing, speed: CodexTier) {
  return event.provider === "codex" ? codexBreakdown(event, price, speed)
    : calculateCostBreakdown({
        model: event.model, timestamp: event.occurredAt,
        input_tokens: event.inputTokens, output_tokens: event.outputTokens,
        cache_creation_input_tokens: event.cacheCreationTokens,
        cache_creation_1h_input_tokens: event.cacheCreation1hTokens,
        cache_read_input_tokens: event.cacheReadTokens,
        speed: speed === "fast" ? "fast" : "standard",
      }, price);
}

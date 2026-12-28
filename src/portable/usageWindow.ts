import { lacksStoredPrice } from "../pricing/stored-cost";
import type { PortableProvider } from "./types";
import type { PortableUsageStore } from "./usageStore";

export type UsageWindow = Awaited<ReturnType<typeof readUsageWindow>>;
export interface WindowRequest {
  provider: PortableProvider;
  since: string;
  until: string;
}

/** Exact instant boundaries are resolved by readDaily, including both partial
 * days. The renderer and the main process only need these small totals. */
export async function readUsageWindow(store: Pick<PortableUsageStore, "readDaily">, request: WindowRequest) {
  const { provider, since, until } = request;
  const rows = await store.readDaily(Intl.DateTimeFormat().resolvedOptions().timeZone, { since, until });
  const missing = new Set<string>();
  const models = new Set<string>();
  let first: string | undefined;
  let inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheCreationTokens = 0, apiCostUSD = 0;
  for (const { firstActivity, reportEvent: event } of rows) {
    if (event.provider !== provider) continue;
    if (!first || Date.parse(firstActivity) < Date.parse(first)) first = firstActivity;
    if (lacksStoredPrice(event)) missing.add(event.model);
    models.add(event.model);
    inputTokens += event.inputTokens;
    outputTokens += event.outputTokens;
    cacheReadTokens += event.cacheReadTokens;
    cacheCreationTokens += event.cacheCreationTokens;
    apiCostUSD += event.costUSD ?? 0;
  }
  return {
    apiCostUSD, first, missingPricingModels: [...missing],
    tokenUsage: {
      inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens,
      totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens,
      models: [...models],
    },
  };
}

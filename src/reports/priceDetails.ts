import { getHistoricalPricingPath, getPortableUsageDir } from "../config/paths";
import { safeModelLabel } from "./safeModelLabel";
import type { PortableUsageEvent as Event } from "../portable/types";
import { codexPricingModel, storedCodexTier } from "../pricing/codex-pricing";
import { sumBreakdown, type ModelPricing } from "../pricing/cost-calculator";
import { LiteLLMFetcher } from "../pricing/litellm-fetcher";
import { costForUsage, readVerifiedRates } from "../pricing/portableCost";
import { lacksStoredPrice, reconcileStoredCost } from "../pricing/stored-cost";
import { inPeriod, matchesScope, summarizeUsage, type InsightFilter } from "./readOnlyUsage";

export type PriceScenario = "original" | "bundled" | "standard";

function coverage(event: Event) {
  if (lacksStoredPrice(event)) {
    const partial = event.pricingVersion !== "unpriced-model" && (event.costUSD !== undefined
      || [event.inputCostUSD, event.outputCostUSD, event.cacheCreationCostUSD, event.cacheReadCostUSD].some(v => v !== undefined));
    return partial ? "incomplete" : "missing";
  }
  if (event.priceOrigin) return event.priceOrigin;
  if (event.pricingVersion === "recorded-zero") return "recorded";
  if (event.pricingVersion === "zero-tokens") return "no-tokens";
  // A rate checksum on older Claude logs may be for a breakdown scaled to a recorded price.
  if (event.provider === "codex" && event.pricingVersion?.startsWith("litellm:")) return "calculated";
  return "unknown";
}

function describe(event: Event) {
  const version = event.pricingVersion;
  const tier = storedCodexTier(version);
  const tierOrigin = event.tierOrigin ?? (version?.includes(";via=profile;") ? "profile"
    : version?.includes(";via=config;") ? "config" : "unknown");
  const model = event.model;
  const calculatedModel = event.synthetic || model === "codex-auto-review" || model === "unknown"
    ? null : event.provider === "codex" ? codexPricingModel(model) : model;
  return {
    provider: event.provider, model: safeModelLabel(model),
    calculatedModel: calculatedModel ? safeModelLabel(calculatedModel) : null, modelOrigin: event.modelOrigin ?? "unknown",
    source: coverage(event), tier: tier ?? (tierOrigin === "default" ? "standard" : "unknown"), tierOrigin,
  };
}

function accumulator() {
  return { events: 0, knownUSD: 0, missing: 0, incomplete: 0, estimated: 0,
    compared: 0, comparisonUSD: null as number | null,
    comparable: 0, comparableStoredUSD: 0, differenceUSD: null as number | null };
}

function groupFor(meta: ReturnType<typeof describe>, scenario: PriceScenario, verified: boolean) {
  return {
    ...meta, ...accumulator(),
    comparison: verified ? "verified" : scenario === "original" ? "unavailable" : "bundled",
    comparisonTier: scenario === "standard" || meta.tier === "unknown" ? "standard" : meta.tier,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
    cache5m: 0, cache1h: 0, cacheUnknown: 0, uncoveredInputTokens: 0,
    costs: { input: 0, output: 0, read: 0, write: 0 },
    priced: { input: 0, output: 0, read: 0, write: 0 },
  };
}

type Group = ReturnType<typeof groupFor>;
type Source = Group["source"];

function count(total: ReturnType<typeof accumulator>, source: Source, stored: number, alternative: number | null) {
  total.events++;
  total.knownUSD += stored;
  if (source === "missing") total.missing++;
  if (source === "incomplete") total.incomplete++;
  if (source === "estimated" || source === "fallback") total.estimated++;
  if (alternative === null) return;
  total.compared++;
  total.comparisonUSD = (total.comparisonUSD ?? 0) + alternative;
  if (source === "incomplete" || source === "missing") return;
  total.comparable++;
  total.comparableStoredUSD += stored;
  total.differenceUSD = (total.differenceUSD ?? 0) + (alternative - stored);
}

function collect(group: Group, event: Event, price?: ModelPricing | null) {
  group.inputTokens += event.inputTokens;
  group.outputTokens += event.outputTokens;
  group.cacheReadTokens += event.cacheReadTokens;
  group.cacheCreationTokens += event.cacheCreationTokens;
  if (event.cacheCreation1hTokens === undefined || event.provider === "codex") group.cacheUnknown += event.cacheCreationTokens;
  else {
    group.cache1h += event.cacheCreation1hTokens;
    group.cache5m += event.cacheCreationTokens - event.cacheCreation1hTokens;
  }
  if (group.source === "missing") group.uncoveredInputTokens += event.inputTokens + event.cacheReadTokens + event.cacheCreationTokens;
  if (group.source === "incomplete") {
    if (event.inputCostUSD === undefined) group.uncoveredInputTokens += event.inputTokens;
    if (event.cacheReadCostUSD === undefined) group.uncoveredInputTokens += event.cacheReadTokens;
    if (event.cacheCreationCostUSD === undefined) group.uncoveredInputTokens += event.cacheCreationTokens;
  }
  if (!price || !group.calculatedModel || event.synthetic) return null;
  // Do not mistake a missing component for a published zero rate.
  if ((event.inputTokens && price.input_cost_per_token === undefined)
    || (event.outputTokens && price.output_cost_per_token === undefined)
    || (event.cacheReadTokens && price.cache_read_input_token_cost === undefined
      && (event.provider === "claude" || price.input_cost_per_token === undefined))
    || (event.cacheCreationTokens && price.cache_creation_input_token_cost === undefined
      && price.input_cost_per_token === undefined)) return null;
  const tier = group.comparisonTier === "flex" || group.comparisonTier === "fast" ? group.comparisonTier : "standard";
  const costs = costForUsage(event, price, tier);
  if (!costs || Object.values(costs).some(v => !Number.isFinite(v) || v < 0)) return null;
  group.costs.input += costs.inputCostUSD;
  group.costs.output += costs.outputCostUSD;
  group.costs.read += costs.cacheReadCostUSD;
  group.costs.write += costs.cacheCreationCostUSD;
  group.priced.input += event.inputTokens;
  group.priced.output += event.outputTokens;
  group.priced.read += event.cacheReadTokens;
  group.priced.write += event.cacheCreationTokens;
  return sumBreakdown(costs);
}

function finish({ costs, priced, ...row }: Group) {
  const rate = (key: keyof typeof costs) => priced[key] > 0 ? costs[key] * 1_000_000 / priced[key] : null;
  return { ...row, rates: { input: rate("input"), output: rate("output"), read: rate("read"), write: rate("write") } };
}

/** Keep the alternative and its denominator distinct from the known historical subtotal. */
function priceSummary(scenario: PriceScenario, history: ReadonlyMap<string, ModelPricing> = new Map(), filter?: InsightFilter) {
  const groups = new Map<string, Group>();
  const totals = accumulator();
  const bundled = LiteLLMFetcher.forReadOnlyEstimate();
  const lookup = new Map<string, ModelPricing | null>();
  async function add(event: Event) {
    if (filter && (!matchesScope(event, filter) || !inPeriod(event.occurredAt, filter))) return;
    const meta = describe(event);
    const model = meta.calculatedModel;
    const version = event.pricingVersion?.split(";")[0];
    const verified = scenario === "original" && version ? history.get(version) : undefined;
    if (scenario !== "original" && model && !lookup.has(model)) lookup.set(model, await bundled.getModelPricing(model));
    const key = JSON.stringify([meta, verified ? version : null]);
    let group = groups.get(key);
    if (!group) {
      group = groupFor(meta, scenario, !!verified);
      groups.set(key, group);
    }
    const stored = reconcileStoredCost(event).costUSD;
    const alternative = collect(group, event, verified ?? (model ? lookup.get(model) : null));
    count(group, meta.source, stored, alternative);
    count(totals, meta.source, stored, alternative);
  }
  function result() {
    const rows = [...groups.values()].map(finish).sort((a, b) => b.knownUSD - a.knownUSD || b.events - a.events);
    return { ...totals, scenario, rows };
  }
  return { add, result };
}

export async function explainPrices(
  events: readonly Event[], scenario: PriceScenario, history?: ReadonlyMap<string, ModelPricing>,
) {
  const summary = priceSummary(scenario, history);
  for (const event of events) await summary.add(event);
  return summary.result();
}

export async function readPriceDetails(filter: InsightFilter, scenario: PriceScenario,
  root = getPortableUsageDir(), historyPath = getHistoricalPricingPath()) {
  const rates = scenario === "original" ? await readVerifiedRates(historyPath) : undefined;
  return summarizeUsage(root, filter, () => priceSummary(scenario, rates, filter));
}

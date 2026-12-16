import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { readCodexTokensFromFilesStrict } from "../src/pricing/codex-log-reader";
import { readClaudeUsageEntriesFromFilesStrict } from "../src/pricing/jsonl-reader";
import { calculateCodexApiCostBreakdown, calculateCodexUsageCost } from "../src/pricing/codex-cost-calculator";
import { fromClaudeEntries, fromCodexEvents, toCodexEvents } from "../src/portable/eventAdapters";
import { enrichPortableEventCosts } from "../src/portable/costEnrichment";
import type { HistoricalPricingResolver } from "../src/pricing/historical-pricing-resolver";

const timestamp = "2026-03-16T10:00:00Z";
const pricing = { input_cost_per_token: 1e-6, output_cost_per_token: 10e-6,
  cache_read_input_token_cost: 0.2e-6, cache_creation_input_token_cost: 2e-6,
  provider_specific_entry: { fast: 2 } };
const resolver = {
  getModelPricing: vi.fn(async () => pricing),
  getModelPricingBatch: vi.fn(async (_m: string, dates: readonly string[]) =>
    dates.map(() => ({ pricing, pricingVersion: "fixture" }))),
};
const live = resolver as unknown as HistoricalPricingResolver;
const refs = [{file:"s.jsonl", baseDir:"."}];
const stream = (rows: unknown[]) => ({ createReadStream: () => Readable.from(rows.map(row => JSON.stringify(row) + "\n")) });
const setting = (tier?: string) => ({
  type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { service_tier: tier } },
});
const count = { timestamp, type:"event_msg", payload: {type:"token_count",info:{
  model: "gpt-5-codex-mini", last_token_usage: { input_tokens: 100000, output_tokens: 10000 },
} } };

describe("historical pricing inputs", () => {
  it("uses one lookup per price model for totals and coverage, preserving timestamp order", async () => {
    const [sample] = await readCodexTokensFromFilesStrict(refs, undefined, stream([count]));
    const later = "2026-03-17T10:00:00Z";
    const getModelPricingBatch = vi.fn(async (model: string, dates: readonly unknown[]) =>
      dates.map(date => model === "missing" ? null : {
        pricing: { input_cost_per_token: date === later ? 3e-6 : 1e-6, output_cost_per_token: 0 },
        pricingVersion: "fixture",
      }));
    const result = await calculateCodexUsageCost([
      { ...sample, timestamp: later }, { ...sample, model: "missing" },
      { ...sample, model: "gpt-5.1-codex-mini" }, { ...sample, model: "missing" },
    ], { getModelPricingBatch }, "standard");
    expect(getModelPricingBatch).toHaveBeenCalledTimes(2);
    expect(getModelPricingBatch).toHaveBeenCalledWith("gpt-5.1-codex-mini", [later, timestamp]);
    expect(result.apiCostUSD).toBeCloseTo(0.4);
    expect(result.missingPricingModels).toEqual(["missing"]);
  });

  it("uses each recorded tier consistently regardless of today's configuration", async () => {
    const events = await readCodexTokensFromFilesStrict(refs, undefined, stream([
      setting("default"), count, setting("priority"), count, setting("standard"), count,
    ]));
    for (const tier of ["fast","standard"] as const) {
      const cost = await calculateCodexApiCostBreakdown(events, live, tier);
      expect(resolver.getModelPricingBatch).toHaveBeenLastCalledWith("gpt-5.1-codex-mini", [timestamp, timestamp, timestamp]);
      expect(cost.inputCostUSD).toBeCloseTo(0.4);
      expect(cost.outputCostUSD).toBeCloseTo(0.4);
      const stored = await enrichPortableEventCosts(fromCodexEvents(events), resolver, tier);
      expect(stored.map(e => Number(e.costUSD?.toFixed(2)))).toEqual([0.2,0.4,0.2]);
      expect(stored.map(e => e.pricingVersion)).toEqual(["fixture;speed=standard","fixture;speed=fast","fixture;speed=standard"]);
    }
  });

  it("keeps Flex across omitted settings, missing prices, retries and portable reads", async () => {
    const events = await readCodexTokensFromFilesStrict(refs, undefined, stream([
      setting("priority"), count, setting("Flex"), setting(), count, setting("default"), count,
    ]));
    expect(events.map(e => e.speed)).toEqual(["fast", "flex", "standard"]);
    const incomplete = await calculateCodexUsageCost(events, resolver, "fast");
    expect(incomplete.apiCostUSD).toBeCloseTo(0.6);
    expect(incomplete.missingPricingModels).toEqual(["gpt-5.1-codex-mini"]);
    const pending = await enrichPortableEventCosts(fromCodexEvents(events), resolver, "fast");
    expect(pending[1].pricingVersion).toBe("pending;speed=flex");
    expect(pending[1].costUSD).toBeUndefined();
    const withFlex = { getModelPricingBatch: async (_: string, dates: readonly unknown[]) =>
      dates.map(() => ({ pricing: { ...pricing, provider_specific_entry: { fast: 2, flex: 0.25 } },
        pricingVersion: "updated" })) };
    const priced = await enrichPortableEventCosts(pending, withFlex, "standard");
    expect(priced[1].costUSD).toBeCloseTo(0.05);
    expect(priced[1].pricingVersion).toBe("updated;speed=flex");
    const restored = toCodexEvents(priced);
    expect(restored.map(e => e.speed)).toEqual(["fast", "flex", "standard"]);
    const complete = await calculateCodexUsageCost(restored, withFlex, "fast");
    expect(complete.apiCostUSD).toBeCloseTo(0.65);
    expect(complete.missingPricingModels).toEqual([]);
  });

  it("inherits missing settings, clears an unknown tier and retains explicit prices after a retry", async () => {
    const events = await readCodexTokensFromFilesStrict(refs, undefined, stream([
      setting("fast"), setting(), count, setting("not-supported"), count,
    ]));
    const retry = await enrichPortableEventCosts(fromCodexEvents(events), {
      getModelPricingBatch: async () => [null, null],
    }, "standard");
    const priced = await enrichPortableEventCosts(retry, resolver, "standard");
    expect(priced.map(e => e.pricingVersion)).toEqual(["fixture;speed=fast","fixture;speed=standard"]);
  });

  it("subtracts cumulative cache writes once, then preserves them through the portable round trip", async () => {
    const total = (input: number, read: number, write: number, output: number) => ({
      timestamp, type: "event_msg", payload: { type:"token_count", info: { model: "fixture",
        total_token_usage: { input_tokens: input, cached_input_tokens: read,
          cache_write_input_tokens: write, output_tokens: output },
      } },
    });
    const events = await readCodexTokensFromFilesStrict(refs, undefined, stream([
      total(100, 60, 20, 10), total(200, 100, 50, 25),
    ]));
    const saved = fromCodexEvents(events);
    expect(saved.map(e => [e.inputTokens, e.cacheReadTokens, e.cacheCreationTokens, e.outputTokens]))
      .toEqual([[20,60,20,10],[30,40,30,15]]);
    expect(toCodexEvents(saved).map(e => e.totalTokens)).toEqual([110,115]);
    const priced = await enrichPortableEventCosts(saved, resolver, "standard");
    expect(priced.reduce((sum,e)=>sum+(e.costUSD??0),0)).toBeCloseTo(0.00042, 9);
    const costs = await calculateCodexApiCostBreakdown(events, live, "standard");
    expect(costs.cacheCreationCostUSD).toBeCloseTo(0.0001, 9);
  });

  it("uses Claude fast speed and respects a recorded zero", async () => {
    const entry = { timestamp, message: { model:"claude-test",usage:{ input_tokens: 100000,output_tokens:10000,speed:"fast" } } };
    const events = await readClaudeUsageEntriesFromFilesStrict(refs, undefined, stream([entry, {...entry,costUSD:0}]));
    const priced = await enrichPortableEventCosts(fromClaudeEntries(events), resolver, "standard");
    expect(priced[0].costUSD).toBeCloseTo(0.4);
    expect(priced[1].costUSD).toBe(0);
  });
});

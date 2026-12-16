import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelPricing } from "../src/pricing/cost-calculator";
import { HistoricalPricingResolver, resetHistoricalPricingResolverCacheForTests, type ModelPricingLookup } from "../src/pricing/historical-pricing-resolver";
import { enrichPortableEventCosts } from "../src/portable/costEnrichment";
import { fromCodexEvents } from "../src/portable/eventAdapters";
import { LITELLM_PRICING_SOURCE } from "../src/pricing/litellm-fetcher";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  resetHistoricalPricingResolverCacheForTests();
});

function temporaryHistoryPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qb-historical-pricing-"));
  tempDirs.push(dir);
  return path.join(dir, "cache", "historical-model-prices.json");
}

describe("HistoricalPricingResolver", () => {
  it("resolves a model batch with stable pricing versions using one lookup", async () => {
    const lookup = { getModelPricing: vi.fn(async () => ({ input_cost_per_token: 5e-6 })) };
    const resolver = new HistoricalPricingResolver(lookup, {
      historyPath: temporaryHistoryPath(),
      now: () => new Date("2026-06-01T00:00:00.000Z"),
    });

    const resolved = await resolver.getModelPricingBatch("test-model", [
      "2026-05-01T00:00:00.000Z",
      "2026-06-02T00:00:00.000Z",
      "2026-06-03T00:00:00.000Z",
    ]);

    expect(lookup.getModelPricing).toHaveBeenCalledOnce();
    expect(resolved).toHaveLength(3);
    expect(resolved.every((item) => item?.pricingVersion === resolved[0]?.pricingVersion)).toBe(true);
    expect(resolved[0]?.pricingVersion).toMatch(/^litellm:[a-f0-9]{64}$/);
    expect(resolved[0]?.pricing).toEqual({ input_cost_per_token: 5e-6 });
  });

  it("uses the price observed before each event when a model price changes", async () => {
    const historyPath = temporaryHistoryPath();
    let currentPricing: ModelPricing = { input_cost_per_token: 10e-6, output_cost_per_token: 20e-6 };
    let now = new Date("2026-05-01T00:00:00.000Z");
    const lookup: ModelPricingLookup = { getModelPricing: async () => currentPricing };

    const resolver = new HistoricalPricingResolver(lookup, { historyPath, now: () => now });
    await resolver.getModelPricing("test-model", "2026-05-01T00:00:00.000Z");

    currentPricing = { input_cost_per_token: 5e-6, output_cost_per_token: 10e-6 };
    now = new Date("2026-06-01T00:00:00.000Z");
    await resolver.getModelPricing("test-model", "2026-06-01T00:00:00.000Z");

    expect(await resolver.getModelPricing("test-model", "2026-05-02T12:00:00.000Z"))
      .toEqual({ input_cost_per_token: 10e-6, output_cost_per_token: 20e-6 });
    expect(await resolver.getModelPricing("test-model", "2026-06-02T12:00:00.000Z"))
      .toEqual({ input_cost_per_token: 5e-6, output_cost_per_token: 10e-6 });
  });

  it("retries a missing Flex multiplier without replacing the historical input rate", async () => {
    const historyPath = temporaryHistoryPath();
    let now = new Date("2026-05-01T00:00:00Z");
    let pricing: ModelPricing = { input_cost_per_token: 1e-6 };
    const makeResolver = () => new HistoricalPricingResolver({ getModelPricing: async () => pricing },
      { historyPath, now: () => now });
    const events = fromCodexEvents([{
      timestamp: "2026-05-02T00:00:00Z", model: "fixture", speed: "flex", isFallback: false,
      session: "test", directory: ".", inputTokens: 100000, cachedInputTokens: 0,
      outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 100000,
    }]);
    const pending = await enrichPortableEventCosts(events, makeResolver(), "fast");
    expect(pending[0].costUSD).toBeUndefined();
    resetHistoricalPricingResolverCacheForTests();
    now = new Date("2026-06-01T00:00:00Z");
    pricing = { input_cost_per_token: 4e-6, provider_specific_entry: { flex: 0.5 } };
    const [priced] = await enrichPortableEventCosts(pending, makeResolver(), "fast");
    expect(priced.costUSD).toBeCloseTo(0.05);
    expect(priced.pricingVersion).toMatch(/;speed=flex$/);
  });

  it("versions changes to Flex independently of the standard and fast rates", async () => {
    let flex = 0.5;
    let now = new Date("2026-05-01T00:00:00Z");
    const resolver = new HistoricalPricingResolver({
      getModelPricing: async () => ({ input_cost_per_token: 1, provider_specific_entry: { fast: 2, flex } }),
    }, { historyPath: temporaryHistoryPath(), now: () => now });
    const first = now.toISOString();
    await resolver.getModelPricing("fixture", first);
    now = new Date("2026-06-01T00:00:00Z");
    flex = 0.25;
    const rates = await resolver.getModelPricingBatch("fixture", [first, now.toISOString()]);
    expect(rates.map(rate => rate?.pricing.provider_specific_entry?.flex)).toEqual([0.5, 0.25]);
    expect(rates[0]?.pricingVersion).not.toBe(rates[1]?.pricingVersion);
  });

  it("uses the current price for legacy events without an earlier snapshot", async () => {
    const currentPricing: ModelPricing = { input_cost_per_token: 5e-6, output_cost_per_token: 10e-6 };
    const lookup: ModelPricingLookup = { getModelPricing: async () => currentPricing };
    const resolver = new HistoricalPricingResolver(lookup, {
      historyPath: temporaryHistoryPath(),
      now: () => new Date("2026-06-01T00:00:00.000Z"),
    });

    expect(await resolver.getModelPricing("test-model", "2026-01-15T00:00:00.000Z")).toEqual(currentPricing);
  });

  it("persists one canonical epoch with a SHA-256 checksum when a price is unchanged", async () => {
    const historyPath = temporaryHistoryPath();
    const currentPricing: ModelPricing = {
      input_cost_per_token: 5e-6,
      output_cost_per_token: 10e-6,
      provider_specific_entry: { fast: 2 },
    };
    const lookup: ModelPricingLookup = { getModelPricing: async () => currentPricing };
    const resolver = new HistoricalPricingResolver(lookup, {
      historyPath,
      now: () => new Date("2026-06-01T00:00:00.000Z"),
    });

    await resolver.getModelPricing("test-model", "2026-06-01T00:00:00.000Z");
    await resolver.getModelPricing("test-model", "2026-06-02T00:00:00.000Z");

    const history = JSON.parse(fs.readFileSync(historyPath, "utf8"));
    expect(history.source).toBe(LITELLM_PRICING_SOURCE);
    expect(history.epochs["test-model"]).toEqual([
      expect.objectContaining({
        fetchedAt: "2026-06-01T00:00:00.000Z",
        checksum: expect.stringMatching(/^[a-f0-9]{64}$/),
        pricing: currentPricing,
      }),
    ]);
  });

  it("loads history once and only persists when a changed price adds an epoch", async () => {
    const historyPath = temporaryHistoryPath();
    let reads = 0;
    let writes = 0;
    let stored: string | undefined;
    let currentPricing: ModelPricing = { input_cost_per_token: 5e-6 };
    const resolver = new HistoricalPricingResolver({ getModelPricing: async () => currentPricing }, {
      historyPath,
      storage: {
        read: async () => { reads++; return stored; },
        write: async (_path, content) => { writes++; stored = content; },
      },
    });

    await resolver.getModelPricing("test-model", "2026-06-01T00:00:00.000Z");
    await Promise.all(Array.from({ length: 10 }, () => resolver.getModelPricing("test-model", "2026-06-02T00:00:00.000Z")));
    expect({ reads, writes }).toEqual({ reads: 1, writes: 1 });

    currentPricing = { input_cost_per_token: 4e-6 };
    await resolver.getModelPricing("test-model", "2026-06-03T00:00:00.000Z");
    expect({ reads, writes }).toEqual({ reads: 1, writes: 2 });
  });

  it("treats malformed history files as an empty history", async () => {
    const historyPath = temporaryHistoryPath();
    fs.mkdirSync(path.dirname(historyPath), { recursive: true });
    fs.writeFileSync(historyPath, JSON.stringify({
      version: 1,
      source: LITELLM_PRICING_SOURCE,
      epochs: { "test-model": "not-an-epoch-list" },
    }));
    const currentPricing: ModelPricing = { input_cost_per_token: 5e-6 };
    const lookup: ModelPricingLookup = { getModelPricing: async () => currentPricing };
    const resolver = new HistoricalPricingResolver(lookup, {
      historyPath,
      now: () => new Date("2026-06-01T00:00:00.000Z"),
    });

    await expect(resolver.getModelPricing("test-model", "2026-06-02T00:00:00.000Z"))
      .resolves.toEqual(currentPricing);
  });

  it("retains epochs for distinct models resolved concurrently", async () => {
    const historyPath = temporaryHistoryPath();
    const lookup: ModelPricingLookup = {
      getModelPricing: async (modelName) => ({ input_cost_per_token: Number(modelName.slice(6)) * 1e-6 }),
    };
    const resolver = new HistoricalPricingResolver(lookup, {
      historyPath,
      now: () => new Date("2026-06-01T00:00:00.000Z"),
    });
    const modelNames = Array.from({ length: 12 }, (_, index) => `model-${index}`);

    await Promise.all(modelNames.map((modelName) => resolver.getModelPricing(modelName, "2026-06-02T00:00:00.000Z")));

    const history = JSON.parse(fs.readFileSync(historyPath, "utf8"));
    expect(Object.keys(history.epochs).sort()).toEqual(modelNames.sort());
  });

  it("serializes concurrent updates from resolvers sharing a history path", async () => {
    const historyPath = temporaryHistoryPath();
    const resolverA = new HistoricalPricingResolver({
      getModelPricing: async () => ({ input_cost_per_token: 5e-6 }),
    }, { historyPath, now: () => new Date("2026-06-01T00:00:00.000Z") });
    const resolverB = new HistoricalPricingResolver({
      getModelPricing: async () => ({ input_cost_per_token: 10e-6 }),
    }, { historyPath, now: () => new Date("2026-06-01T00:00:00.000Z") });

    await Promise.all([
      resolverA.getModelPricing("model-a", "2026-06-02T00:00:00.000Z"),
      resolverB.getModelPricing("model-b", "2026-06-02T00:00:00.000Z"),
    ]);

    const history = JSON.parse(fs.readFileSync(historyPath, "utf8"));
    expect(Object.keys(history.epochs).sort()).toEqual(["model-a", "model-b"]);
  });

  it("stores a __proto__ model name without prototype collisions", async () => {
    const currentPricing: ModelPricing = { input_cost_per_token: 5e-6 };
    const lookup: ModelPricingLookup = { getModelPricing: async () => currentPricing };
    const resolver = new HistoricalPricingResolver(lookup, {
      historyPath: temporaryHistoryPath(),
      now: () => new Date("2026-06-01T00:00:00.000Z"),
    });

    await expect(resolver.getModelPricing("__proto__", "2026-06-02T00:00:00.000Z"))
      .resolves.toEqual(currentPricing);
  });

  it("chooses the epoch with the latest fetchedAt when history insertion order is nonmonotonic", async () => {
    const historyPath = temporaryHistoryPath();
    let currentPricing: ModelPricing = { input_cost_per_token: 10e-6 };
    let now = new Date("2026-06-01T00:00:00.000Z");
    const lookup: ModelPricingLookup = { getModelPricing: async () => currentPricing };
    const resolver = new HistoricalPricingResolver(lookup, { historyPath, now: () => now });

    await resolver.getModelPricing("test-model", "2026-06-01T00:00:00.000Z");
    currentPricing = { input_cost_per_token: 5e-6 };
    now = new Date("2026-05-01T00:00:00.000Z");
    await resolver.getModelPricing("test-model", "2026-05-01T00:00:00.000Z");

    expect(await resolver.getModelPricing("test-model", "2026-06-02T00:00:00.000Z"))
      .toEqual({ input_cost_per_token: 10e-6 });
  });

  it("returns normalized persisted pricing after checksum validation", async () => {
    const historyPath = temporaryHistoryPath();
    const pricing = { input_cost_per_token: 5e-6 };
    const persistedPricing = { ...pricing, unrelated_metadata: "not-a-calculation-field" };
    const checksum = createHash("sha256").update(JSON.stringify(pricing)).digest("hex");
    fs.mkdirSync(path.dirname(historyPath), { recursive: true });
    fs.writeFileSync(historyPath, JSON.stringify({
      version: 1,
      source: LITELLM_PRICING_SOURCE,
      epochs: {
        "test-model": [{ fetchedAt: "2026-06-01T00:00:00.000Z", checksum, pricing: persistedPricing }],
      },
    }));
    const lookup: ModelPricingLookup = { getModelPricing: async () => pricing };
    const resolver = new HistoricalPricingResolver(lookup, {
      historyPath,
      now: () => new Date("2026-06-03T00:00:00.000Z"),
    });

    await expect(resolver.getModelPricing("test-model", "2026-06-02T00:00:00.000Z"))
      .resolves.toEqual(pricing);
  });
});

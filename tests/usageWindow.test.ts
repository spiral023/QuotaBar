import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/config/settings";
import { fromCodexEvents } from "../src/portable/eventAdapters";
import { PortableUsageStore } from "../src/portable/usageStore";
import { readUsageWindow, type WindowRequest } from "../src/portable/usageWindow";
import { PricingEngine } from "../src/pricing/subscription-factor";
import { HistoricalPricingResolver } from "../src/pricing/historical-pricing-resolver";

describe("stored rolling cost on live cards", () => {
  let root: string, store: PortableUsageStore;
  const end = Date.parse("2026-12-27T12:15:00Z");
  const day = 86400000;
  const time = (ms: number) => new Date(ms).toISOString();
  const snapshot = { provider: "codex", status: "ok", windows: [], updatedAt: time(end) } as const;
  const event = (ms: number, costUSD?: number) => fromCodexEvents([{
    model: "fixture", timestamp: time(ms), session: "s", isFallback: false, directory: ".",
    inputTokens: 200, cachedInputTokens: 30, cacheCreationTokens: 10,
    outputTokens: 50, reasoningOutputTokens: 20, totalTokens: 250, costUSD,
  }])[0];

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "quota-window-"));
    store = new PortableUsageStore(root);
    vi.spyOn(Date, "now").mockReturnValue(end);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { force: true, recursive: true });
  });

  it.each([7, 30])("includes both exact boundaries and excludes adjacent instants for %i rolling days", async days => {
    const start = end - days * day;
    await store.upsert([event(start - 1, 200), event(start, 0), event(end - 1, 5), event(end, 2), event(end + 1, 300),
      { ...event(start + 1, 100), source: "claude-log", provider: "claude" }]);
    const readWindow = vi.fn((request: WindowRequest) => readUsageWindow(store, request));
    const getModelPricing = vi.fn(async () => null);
    const engine = new PricingEngine({ ...defaultSettings, costWindow: days === 7 ? "7d" : "30d", plans: [] },
      undefined, undefined, undefined, undefined, {
        readWindow, pricingResolver: new HistoricalPricingResolver({ getModelPricing }),
      });
    const result = await engine.calculateFactor({ ...snapshot, windows: [] });
    expect(readWindow).toHaveBeenCalledWith({ provider: "codex", since: time(start), until: time(end) });
    expect(result).toMatchObject({
      apiCostUSD: 7, factor: null, isEstimate: false, windowDays: days, calculationMode: "fixed",
      tokenUsage: { inputTokens: 480, outputTokens: 150, cacheReadTokens: 90, cacheCreationTokens: 30,
        totalTokens: 750, models: ["fixture"] },
    });
    expect(getModelPricing).not.toHaveBeenCalled();
  });

  it("uses the first stored request in all-time mode and never treats unpriced usage as free", async () => {
    await store.upsert([event(end - 4 * day), event(end, 8)]);
    const engine = new PricingEngine({ ...defaultSettings, costWindow: "all", plans: [] },
      undefined, undefined, undefined, undefined, { readWindow: request => readUsageWindow(store, request) });
    const result = await engine.calculateFactor({ ...snapshot, windows: [] });
    expect(result).toMatchObject({ apiCostUSD: 8, windowDays: 4, missingPricingModels: ["fixture"],
      calculationMode: "actual-span", factor: null, isEstimate: true });
  });

  it("does not start a parallel archive scan while history is preparing", async () => {
    const readWindow = vi.fn(async () => undefined);
    const engine = new PricingEngine(defaultSettings, undefined, undefined, undefined, undefined, { readWindow });
    expect(await engine.calculateFactor({ ...snapshot, windows: [] })).toBeUndefined();
    expect(readWindow).toHaveBeenCalledOnce();
  });
});

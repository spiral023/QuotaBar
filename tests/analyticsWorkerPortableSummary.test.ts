import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/config/settings";
import { fromClaudeEntries, fromCodexEvents } from "../src/portable/eventAdapters";
import { PortableUsageStore } from "../src/portable/usageStore";
import { runAnalyticsTask } from "../src/main/analyticsWorker";

vi.mock("../src/portable/quotaStore", () => ({
  readQuotaSnapshots: vi.fn(async () => []),
}));

afterEach(() => vi.restoreAllMocks());

describe("analytics summary portable isolation", () => {
  it("prices the same seven-day interval in the summary, analytics total and daily chart", async () => {
    const periodStartMs = new Date(2026, 10, 9, 12).getTime();
    const periodEndMs = new Date(2026, 10, 16, 12).getTime();
    const usageEvents = fromClaudeEntries([{
      provider: "claude", timestamp: new Date(periodStartMs).toISOString(), model: "test-model",
      project: "test", session: "one", inputTokens: 10, outputTokens: 0,
      cacheCreationTokens: 0, cacheReadTokens: 0, costUSD: 14,
    }]);
    const input = {
      periodStartMs, periodEndMs, nowMs: periodEndMs, since: "2026-11-09", until: "2026-11-16",
      windowDays: 7, cacheHitRate: { claude: 0, codex: 0 }, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      settings: { ...defaultSettings, plans: [{
        id: "plan", name: "Plan", provider: "claude" as const, currency: "USD" as const,
        startsAt: "2026-01-01T00:00:00Z", endsAt: null, amount: 30,
      }] },
    };
    const summary = await runAnalyticsTask({ ...input, task: "summary" }, { usageEvents });
    const analytics = await runAnalyticsTask({ ...input, task: "get" }, { usageEvents });
    for (const result of [summary, analytics]) {
      expect(result.apiCostUSD.total).toBe(14);
      expect(result.subscriptionCostUSD.total).toBe(7);
      expect(result.roiFactor.combined).toBe(2);
    }
    expect(analytics.dailyBuckets.map(day => day.claudeSubUSD)).toEqual([0.5, 1, 1, 1, 1, 1, 1, 0.5]);
  });

  it("reuses one module-level portable store across prewarm and summary tasks", async () => {
    const receivers: unknown[] = [];
    const warm = vi.spyOn(PortableUsageStore.prototype, "prewarm").mockImplementation(async function (this: PortableUsageStore) { receivers.push(this); });
    const read = vi.spyOn(PortableUsageStore.prototype, "read").mockImplementation(async function (this: PortableUsageStore) { receivers.push(this); return []; });
    const range = { since: "2026-07-01T00:00:00.000Z", until: "2026-07-31T23:59:59.999Z" };
    await runAnalyticsTask({ task: "prewarm", usageRange: range, quotaRange: range });
    await runAnalyticsTask({ task: "summary", periodStartMs: Date.parse(range.since), periodEndMs: Date.parse(range.until), windowDays: 30, since: "2026-07-01", until: "2026-07-31", settings: defaultSettings, cacheHitRate: { claude: 0, codex: 0 }, usageRange: range, quotaRange: range });
    expect(warm).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(receivers[0]).toBe(receivers[1]);
  });
  it("prewarms exactly the explicit bounded usage and quota ranges", async () => {
    const store = new PortableUsageStore("unused");
    const read = vi.spyOn(store, "prewarm").mockResolvedValue(undefined);
    const readQuota = vi.fn(async () => []);
    const usageRange = { since: "2026-07-01T00:00:00.000Z", until: "2026-07-31T23:59:59.999Z" };
    const quotaRange = { since: "2026-07-07T00:00:00.000Z", until: "2026-07-14T00:00:00.000Z" };
    await runAnalyticsTask({ task: "prewarm", usageRange, quotaRange }, { usageStore: store, readQuotaSnapshots: readQuota });
    expect(read).toHaveBeenCalledWith(usageRange);
    expect(readQuota).toHaveBeenCalledWith(expect.any(String), quotaRange);
  });

  it("builds summary before invoking provider history readers", async () => {
    const usageEvents = [
      ...fromClaudeEntries([{
        provider: "claude", timestamp: "2026-07-10T10:00:00.000Z", model: "claude-test",
        project: "project", session: "session", inputTokens: 10, outputTokens: 5,
        cacheCreationTokens: 0, cacheReadTokens: 0, costUSD: 1,
      }]),
      ...fromCodexEvents([{
        timestamp: "2026-07-11T10:00:00.000Z", model: "codex-test", isFallback: false,
        session: "session", directory: "project", inputTokens: 20, cachedInputTokens: 5,
        outputTokens: 10, reasoningOutputTokens: 0, totalTokens: 30, costUSD: 2,
        inputCostUSD: 0.5, outputCostUSD: 1, cacheReadCostUSD: 0.5,
      }]),
    ];
    const readClaudeEntries = vi.fn(async () => { throw new Error("Claude history read"); });
    const readCodexEvents = vi.fn(async () => { throw new Error("Codex history read"); });

    const summary = await runAnalyticsTask({
      task: "summary",
      periodStartMs: Date.parse("2026-07-01T00:00:00.000Z"),
      periodEndMs: Date.parse("2026-07-31T23:59:59.999Z"),
      windowDays: 30,
      since: "2026-07-01",
      until: "2026-07-31",
      settings: { ...defaultSettings, pricingOfflineMode: true },
      cacheHitRate: { claude: 0, codex: 0 },
      nowMs: Date.parse("2026-07-31T23:59:59.999Z"),
    }, { usageEvents, readClaudeEntries, readCodexEvents });

    expect(summary.apiCostUSD).toEqual({ claude: 1, codex: 2, total: 3 });
    expect(readClaudeEntries).not.toHaveBeenCalled();
    expect(readCodexEvents).not.toHaveBeenCalled();
  });

  it("derives summary active days only from real provider activity", async () => {
    const [real] = fromClaudeEntries([{ provider: "claude", timestamp: "2026-07-10T10:00:00.000Z", model: "claude-test", project: "project", session: "real", inputTokens: 10, outputTokens: 5, cacheCreationTokens: 0, cacheReadTokens: 0, costUSD: 1 }]);
    const [realCodex] = fromCodexEvents([{ timestamp: "2026-07-12T10:00:00.000Z", model: "codex-test", isFallback: false, session: "codex-real", directory: "project", inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0, totalTokens: 15, costUSD: 1 }]);
    const synthetic = { ...real, id: "synthetic-other", occurredAt: "2026-07-11T10:00:00.000Z", source: "legacy-reconciliation" as const, synthetic: true, costUSD: 2 };
    const summary = await runAnalyticsTask({ task: "summary", periodStartMs: Date.parse("2026-07-10T00:00:00.000Z"), periodEndMs: Date.parse("2026-07-12T23:59:59.999Z"), windowDays: 3, since: "2026-07-10", until: "2026-07-12", settings: { ...defaultSettings, pricingOfflineMode: true }, cacheHitRate: { claude: 0, codex: 0 } }, { usageEvents: [real, synthetic, realCodex] });
    expect(summary.apiCostUSD.claude).toBe(3);
    expect(summary.apiCostUSD.codex).toBe(1);
    expect(summary.activeDays).toBe(2);

    const reconciliationOnly = await runAnalyticsTask({ task: "summary", periodStartMs: Date.parse("2026-07-10T00:00:00.000Z"), periodEndMs: Date.parse("2026-07-11T23:59:59.999Z"), windowDays: 2, since: "2026-07-10", until: "2026-07-11", settings: { ...defaultSettings, pricingOfflineMode: true }, cacheHitRate: { claude: 0, codex: 0 } }, { usageEvents: [synthetic] });
    expect(reconciliationOnly.apiCostUSD.claude).toBe(2);
    expect(reconciliationOnly.activeDays).toBe(0);
  });

  it("bounds store reads and excludes future events from all summary metrics", async () => {
    const usageEvents = fromClaudeEntries([
      {
        provider: "claude", timestamp: "2026-07-10T10:00:00.000Z", model: "claude-test",
        project: "project", session: "session", inputTokens: 1, outputTokens: 1,
        cacheCreationTokens: 0, cacheReadTokens: 0, costUSD: 0.5,
      },
      {
        provider: "claude", timestamp: "2026-07-10T11:00:00.000Z", model: "claude-test",
        project: "project", session: "session", inputTokens: 1, outputTokens: 1,
        cacheCreationTokens: 0, cacheReadTokens: 0, costUSD: 0.5,
      },
      {
        provider: "claude", timestamp: "2099-01-01T00:00:00.000Z", model: "future-model",
        project: "project", session: "session", inputTokens: 999, outputTokens: 999,
        cacheCreationTokens: 0, cacheReadTokens: 0, costUSD: 99,
      },
    ]);
    const store = new PortableUsageStore("unused");
    const read = vi.spyOn(store, "read").mockResolvedValue(usageEvents);
    const startMs = Date.parse("2026-07-01T00:00:00.000Z");
    const endMs = Date.parse("2026-07-31T12:00:00.000Z");

    const summary = await runAnalyticsTask({
      task: "summary",
      periodStartMs: startMs,
      periodEndMs: endMs,
      windowDays: 30,
      since: "2026-07-01",
      settings: { ...defaultSettings, pricingOfflineMode: true },
      cacheHitRate: { claude: 0, codex: 0 },
    }, { usageStore: store });

    expect(read).toHaveBeenCalledWith({
      since: new Date(startMs).toISOString(),
      until: new Date(endMs).toISOString(),
    });
    expect(summary.apiCostUSD).toEqual({ claude: 1, codex: 0, total: 1 });
    expect(summary.activeDays).toBe(1);
    expect(summary.avgSessionMinutes).toBe(60);
    expect(summary.topModels.map((model) => model.model)).not.toContain("future-model");
  });
});

describe("analytics get portable isolation", () => {
  it("builds analytics from a bounded portable read without invoking provider readers", async () => {
    const readClaudeEntries = vi.fn(async () => { throw new Error("provider reader must not run"); });
    const readCodexEvents = vi.fn(async () => { throw new Error("provider reader must not run"); });
    const store = new PortableUsageStore("unused");
    const read = vi.spyOn(store, "read").mockResolvedValue(fromClaudeEntries([{
      provider: "claude", timestamp: "2026-07-10T10:00:00.000Z", model: "claude-test",
      project: "project", session: "session", inputTokens: 10, outputTokens: 5,
      cacheCreationTokens: 0, cacheReadTokens: 0, costUSD: 1,
    }]));

    const result = await runAnalyticsTask({
      task: "get",
      periodStartMs: Date.parse("2026-07-01T00:00:00.000Z"),
      windowDays: 30,
      since: "2026-07-01",
      until: "2026-07-31",
      settings: { ...defaultSettings, pricingOfflineMode: true },
      cacheHitRate: { claude: 0, codex: 0 },
      nowMs: Date.parse("2026-07-31T23:59:59.999Z"),
    }, {
      usageStore: store,
      readClaudeEntries,
      readCodexEvents,
    });

    expect(result.apiCostUSD).toEqual({ claude: 1, codex: 0, total: 1 });
    expect(read).toHaveBeenCalledWith({
      since: "2026-07-01T00:00:00.000Z",
      until: "2026-07-31T23:59:59.999Z",
    });
    expect(readClaudeEntries).not.toHaveBeenCalled();
    expect(readCodexEvents).not.toHaveBeenCalled();
  });
});

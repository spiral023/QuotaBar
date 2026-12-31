import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/config/settings";
import { fromClaudeEntries, fromCodexEvents } from "../src/portable/eventAdapters";
import { buildModelsData } from "../src/main/modelsData";
import { runAnalyticsTask } from "../src/main/analyticsWorker";
import { aggregateDaily } from "../src/portable/dailyRollups";
import { generateUsageReport } from "../src/reports/reportService";
import { serializeReport } from "../src/reports/exportReport";

vi.mock("../src/portable/quotaStore", () => ({
  readQuotaSnapshots: vi.fn(async () => [{
    kind: "snapshot", provider: "claude", status: "ok", fetchedAt: "2026-07-10T12:00:00.000Z",
    windows: [{ name: "five_hour", usedPercent: 40, resetsAt: "2026-07-10T15:00:00.000Z" }],
  }]),
}));

const settings = { ...defaultSettings, pricingOfflineMode: true, plans: [] };
const events = [
  ...fromClaudeEntries([
    { provider: "claude" as const, timestamp: "2026-07-10T10:00:00.000Z", model: "claude-haiku-4-5-20251001", project: "/secret/alpha", projectName: "alpha", session: "raw-a", inputTokens: 100, outputTokens: 20, cacheCreationTokens: 10, cacheReadTokens: 30, costUSD: 1.25, inputCostUSD: .5, outputCostUSD: .4, cacheCreationCostUSD: .2, cacheReadCostUSD: .15 },
    { provider: "claude" as const, timestamp: "2026-07-10T10:30:00.000Z", model: "claude-haiku-4-5-20251001", project: "/secret/alpha", projectName: "alpha", session: "raw-a", inputTokens: 50, outputTokens: 10, cacheCreationTokens: 0, cacheReadTokens: 20, costUSD: .75 },
    { provider: "claude" as const, timestamp: "2026-07-11T09:00:00.000Z", model: "claude-opus-4-8", project: "/secret/beta", projectName: "beta", session: "raw-b", inputTokens: 200, outputTokens: 40, cacheCreationTokens: 0, cacheReadTokens: 50, costUSD: 2 },
  ]),
  ...fromCodexEvents([
    { timestamp: "2026-07-10T11:00:00.000Z", model: "gpt-5.5", isFallback: false, session: "raw-x", directory: "/secret/gamma", projectName: "gamma", inputTokens: 300, cachedInputTokens: 100, outputTokens: 60, reasoningOutputTokens: 15, totalTokens: 360, costUSD: 3, inputCostUSD: 1, outputCostUSD: 1.5, cacheReadCostUSD: .5 },
    { timestamp: "2026-07-10T12:00:00.000Z", model: "gpt-5.5", isFallback: false, session: "raw-x", directory: "/secret/gamma", projectName: "gamma", inputTokens: 120, cachedInputTokens: 20, outputTokens: 30, reasoningOutputTokens: 5, totalTokens: 150, costUSD: 1 },
    { timestamp: "2026-07-12T08:00:00.000Z", model: "gpt-5.6", isFallback: false, session: "raw-y", directory: "/secret/delta", projectName: "delta", inputTokens: 80, cachedInputTokens: 0, outputTokens: 25, reasoningOutputTokens: 8, totalTokens: 105, costUSD: .8 },
  ]),
];

describe("portable models and analytics parity", () => {
  it.each([
    ["2026-03-29", "2026-03-28T23:00:00Z", 23],
    ["2026-10-25", "2026-10-24T22:00:00Z", 25],
  ] as const)("keeps reports, exports and analytics aligned on %s in Vienna", async (day, first, hours) => {
    const periodStartMs = Date.parse(first);
    const periodEndMs = periodStartMs + hours * 3600_000 - 1;
    // Include a full hour on each side so both range boundaries are exercised.
    const usageEvents = Array.from({ length: hours + 2 }, (_, i) =>
      [events[0], events[3]].map(e => ({
        ...e, id: e.id + i, occurredAt: new Date(periodStartMs + (i - 1) * 3600_000).toISOString(),
      }))).flat();
    const timezone = "Europe/Vienna";
    const query = { timezone, provider: "all", since: day, until: day, view: "periods" } as const;
    const expected = { totalTokens: hours * 520, costUSD: hours * 4.25 };
    const daily = aggregateDaily(usageEvents, timezone).map(d => d.reportEvent);
    for (const type of ["hourly", "daily", "weekly", "monthly"] as const) {
      const report = await generateUsageReport({ ...query, type }, { usageEvents: type === "hourly" ? usageEvents : daily });
      expect(report.rows).toHaveLength(type === "hourly" ? 2 * hours : 2);
      expect(report.totals).toMatchObject(expected);
      const json = serializeReport(report, { ...query, type, format: "json" });
      expect(JSON.parse(json).totals).toMatchObject(expected);
      const csv = serializeReport(report, { ...query, type, format: "csv" });
      const [header, ...rows] = csv.trim().split("\r\n").map(line => line.slice(1, -1).split('","'));
      for (const [field, total] of Object.entries(expected)) {
        expect(rows.reduce((sum, row) => sum + Number(row[header.indexOf(field)]), 0)).toBe(total);
      }
    }
    const result = await runAnalyticsTask({
      task: "get", periodStartMs, periodEndMs, windowDays: 1, since: day, until: day, timeZone: timezone,
      settings, cacheHitRate: { claude: 0, codex: 0 }, nowMs: periodEndMs,
    }, { usageEvents });
    expect(result.apiCostUSD.total).toBe(expected.costUSD);
    const { claude, codex } = result.totalTokens;
    expect([...Object.values(claude), ...Object.values(codex)].reduce((a, b) => a + b, 0)).toBe(expected.totalTokens);
  });

  it("aggregates UTC model days with authoritative stored costs and components", async () => {
    const data = await buildModelsData({ settings, usageEvents: events, benchmarksFile: path.join(__dirname, "..", "src", "config", "model-benchmarks.json") });
    expect(data.days.map(({ date, provider, model, inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens, costUSD }) =>
      ({ date, provider, model, inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens, costUSD }))).toEqual([
      { date: "2026-07-10", provider: "claude", model: "claude-haiku-4-5", inputTokens: 150, outputTokens: 30, cacheCreationTokens: 10, cacheReadTokens: 50, costUSD: 2 },
      { date: "2026-07-10", provider: "codex", model: "gpt-5.5", inputTokens: 300, outputTokens: 90, cacheCreationTokens: 0, cacheReadTokens: 120, costUSD: 4 },
      { date: "2026-07-11", provider: "claude", model: "claude-opus-4-8", inputTokens: 200, outputTokens: 40, cacheCreationTokens: 0, cacheReadTokens: 50, costUSD: 2 },
      { date: "2026-07-12", provider: "codex", model: "gpt-5.6", inputTokens: 80, outputTokens: 25, cacheCreationTokens: 0, cacheReadTokens: 0, costUSD: .8 },
    ]);
    expect(data.days[0].inputCostUSD).toBe(.5);
    expect(data.days[0].cacheReadCostUSD).toBe(.15);
  });

  it("preserves API costs, active days, sessions, heatmap, cache, models and project stats", async () => {
    const result = await runAnalyticsTask({ task: "get", periodStartMs: Date.parse("2026-07-10T00:00:00Z"), windowDays: 3, since: "2026-07-10", until: "2026-07-12", settings, cacheHitRate: { claude: 40, codex: 28.57 }, nowMs: Date.parse("2026-07-12T23:59:59.999Z") }, { usageEvents: events });
    expect(result).toMatchObject({ apiCostUSD: { claude: 4, codex: 4.8, total: 8.8 }, activeDays: 3, cacheHitRate: { claude: 40, codex: 28.57 } });
    if (!("sessionStats" in result)) throw new Error("expected analytics data");
    expect(result.sessionStats.claude).toMatchObject({ count: 2, avgMinutes: 30 });
    expect(result.sessionStats.codex).toMatchObject({ count: 2, avgMinutes: 60 });
    expect(result.hourHeatmap.all.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(6);
    expect(result.topModels.map(({ model }) => model)).toEqual(expect.arrayContaining(["gpt-5.5", "claude-haiku-4-5"]));
    expect(JSON.stringify(result)).not.toContain("/secret/");
    expect(JSON.stringify(result)).not.toContain("raw-");
    expect(result.fiveHourPressure.claude.total).toBeGreaterThanOrEqual(0);
  });

  it("counts synthetic reconciliation usage without inventing activity", async () => {
    const synthetic = events.filter((event) => event.provider === "claude").slice(0, 2).map((event, index) => ({ ...event, id: `synthetic-${index}`, source: "legacy-reconciliation" as const, synthetic: true, sessionKey: `synthetic-session-${index}` }));
    const result = await runAnalyticsTask({ task: "get", periodStartMs: Date.parse("2026-07-10T00:00:00Z"), windowDays: 1, since: "2026-07-10", until: "2026-07-10", settings, cacheHitRate: { claude: 0, codex: 0 }, nowMs: Date.parse("2026-07-10T23:59:59.999Z") }, { usageEvents: synthetic });
    if (!("sessionStats" in result)) throw new Error("expected analytics data");
    expect(result.apiCostUSD.claude).toBe(2);
    expect(result.totalTokens.claude.input).toBeGreaterThan(0);
    expect(result.activeDays).toBe(0);
    expect(result.sessionStats.claude.count).toBe(0);
    expect(result.sessionStats.claude.sessionsPerActiveDay).toBe(0);
    expect(result.hourHeatmap.claude.every((bucket) => bucket.count === 0)).toBe(true);
    expect(result.topActiveDays.claude).toEqual([]);
  });

  it("counts only real provider days in activity KPIs when reconciliation spans other days", async () => {
    const real = { ...events[0], id: "real-day" };
    const syntheticSameDay = { ...events[1], id: "synthetic-same", source: "legacy-reconciliation" as const, synthetic: true };
    const syntheticOtherDay = { ...events[2], id: "synthetic-other", source: "legacy-reconciliation" as const, synthetic: true };
    const result = await runAnalyticsTask({ task: "get", periodStartMs: Date.parse("2026-07-10T00:00:00Z"), windowDays: 2, since: "2026-07-10", until: "2026-07-11", settings, cacheHitRate: { claude: 0, codex: 0 }, nowMs: Date.parse("2026-07-11T23:59:59.999Z") }, { usageEvents: [real, syntheticSameDay, syntheticOtherDay] });
    if (!("sessionStats" in result)) throw new Error("expected analytics data");
    expect(result.apiCostUSD.claude).toBe(real.costUSD! + syntheticSameDay.costUSD! + syntheticOtherDay.costUSD!);
    expect(result.activeDays).toBe(1);
    expect(result.sessionStats.claude.sessionsPerActiveDay).toBe(1);
  });

  it("assigns Monday calls and their tokens to the same Vienna week", async () => {
    const usageEvents = [events[0], events[3]].map(e => ({ ...e, occurredAt: "2026-12-27T23:30:00.000Z" }));
    const result = await runAnalyticsTask({
      task: "get", periodStartMs: Date.parse("2026-12-27T23:00:00Z"), periodEndMs: Date.parse("2026-12-28T22:59:59.999Z"),
      windowDays: 1, since: "2026-12-28", until: "2026-12-28", timeZone: "Europe/Vienna",
      settings, cacheHitRate: { claude: 0, codex: 0 }, nowMs: Date.parse("2026-12-29T00:00:00Z"),
    }, { usageEvents });
    expect(result.weeklySummary).toMatchObject([{
      weekStart: "2026-12-28", claudeMessages: 1, codexEvents: 1, claudeTokens: 160, codexTokens: 360,
    }]);
  });

  it("keeps a custom-timezone evening event after UTC midnight", async () => {
    const evening = [{ ...events[0], occurredAt: "2026-07-11T03:30:00.000Z" }];
    const result = await runAnalyticsTask({ task: "get", periodStartMs: Date.parse("2026-07-10T04:00:00.000Z"), periodEndMs: Date.parse("2026-07-11T03:59:59.999Z"), windowDays: 1, since: "2026-07-10", until: "2026-07-10", timeZone: "America/New_York", settings, cacheHitRate: { claude: 0, codex: 0 }, nowMs: Date.parse("2026-12-01T00:00:00.000Z") }, { usageEvents: evening });
    if (!("sessionStats" in result)) throw new Error("expected analytics data");
    expect(result.apiCostUSD.claude).toBe(evening[0].costUSD);
    expect(result.sessionStats.claude.count).toBe(1);
  });

  it("keeps provider and backfill readers out of modelsData and analytics worker", () => {
    for (const file of ["modelsData.ts", "analyticsWorker.ts"]) {
      const source = fs.readFileSync(path.join(__dirname, "..", "src", "main", file), "utf8");
      expect(source).not.toMatch(/(?:jsonl-reader|codex-log-reader|backfill-reader)/);
      expect(source).not.toContain('source: "legacy"');
    }
  });
});

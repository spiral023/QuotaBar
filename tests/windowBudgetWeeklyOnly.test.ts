import { describe, expect, it, vi } from "vitest";
import { runAnalyticsTask, type WindowBudgetData } from "../src/main/analyticsWorker";
import type { SnapshotEvent } from "../src/main/debugEvents";
import type { PortableUsageEvent } from "../src/portable/types";

vi.mock("../src/portable/quotaStore", () => ({
  readQuotaSnapshots: vi.fn(async () => []),
}));

const NOW_MS = Date.parse("2026-09-06T00:00:00.000Z");
const WEEKLY_RESETS_AT = "2026-09-12T13:11:14.000Z";

/** Codex-Snapshot der größeren Tarife: nur ein 7d-Fenster, kein 5h-Fenster. */
function weeklyOnlySnapshot(fetchedAt: string, usedPercent: number, resetsAt = WEEKLY_RESETS_AT): SnapshotEvent {
  return {
    kind: "snapshot",
    provider: "codex",
    status: "ok",
    planType: "self_serve_business_prolite",
    windows: [{ name: "weekly", usedPercent, windowSeconds: 604800, resetsAt }],
    fetchedAt,
  };
}

async function buildData(snapshots: SnapshotEvent[]): Promise<WindowBudgetData> {
  return await runAnalyticsTask({
    task: "windowBudget",
    nowMs: NOW_MS,
    providers: [{
      provider: "codex",
      weeklyUsedPercent: 92,
      weeklyResetsAt: WEEKLY_RESETS_AT,
      windowsPerWeek: null,
      burnRatePctPerHour: null,
      pace: null,
      planType: "self_serve_business_prolite",
    }],
  }, {
    usageEvents: [],
    readQuotaSnapshots: async () => snapshots,
  }) as WindowBudgetData;
}

describe("windowBudget series without a five-hour window", () => {
  it("keeps the measured profile when a fresh reading is displayed after midnight", async () => {
    const measuredAt = "2026-12-28T23:30:00.000Z";
    const usageEvents = [
      [1, 72_000], [8, 72_000], [15, 72_000], [22, 72_000],
      [7, 24_000], [14, 24_000], [21, 24_000], [28, 24_000], [23, 3_000],
    ].map(([day, inputTokens]) => ({
      provider: "codex", occurredAt: new Date(Date.UTC(2026, 11, day, day === 1 ? 0 : 12)).toISOString(),
      inputTokens, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0,
    }) as PortableUsageEvent);
    for (const now of [measuredAt, "2026-12-29T00:01:00Z"]) {
      const result = await runAnalyticsTask({
        task: "windowBudget", nowMs: Date.parse(now), providers: [{
          provider: "codex", weeklyUsedPercent: 99, measuredAt, weeklyResetsAt: "2026-12-29T00:20:00Z",
          windowsPerWeek: null, burnRatePctPerHour: null, pace: null, planType: null,
        }],
      }, { usageEvents, readQuotaSnapshots: async () => [] });
      const { forecast, remaining } = result.perProvider.codex;
      expect(forecast.primaryAt).toBe("2026-12-29T00:10:00.000Z");
      expect(remaining.projected.at(-1)).toEqual({ x: Date.parse(forecast.primaryAt!), y: 0 });
    }
  });

  it("calibrates the forecast only with usage from the exact observed interval", async () => {
    const day = 86400000;
    const start = Date.parse(WEEKLY_RESETS_AT) - 7 * day;
    const measurement = NOW_MS - 180000;
    const event = (time: number) => ({
      provider: "codex", occurredAt: new Date(time).toISOString(),
      inputTokens: 2000, outputTokens: 500, cacheCreationTokens: 0, cacheReadTokens: 500,
    }) as PortableUsageEvent;
    const forecast = async (times: (number | string)[], snapshots: SnapshotEvent[] = []) => {
      const usageEvents = [event(start - 15 * day), event(start - 7 * day),
        ...times.map(t => typeof t === "number" ? event(t) : { ...event(start), occurredAt: t })];
      const original = JSON.stringify([usageEvents, snapshots]);
      const result = await runAnalyticsTask({
        task: "windowBudget", nowMs: NOW_MS, providers: [{ provider: "codex", weeklyUsedPercent: 33,
          measuredAt: new Date(measurement).toISOString(), weeklyResetsAt: WEEKLY_RESETS_AT,
          windowsPerWeek: null, burnRatePctPerHour: null, pace: null, planType: "self_serve_business_prolite" }],
      }, { usageEvents, readQuotaSnapshots: async () => snapshots }) as WindowBudgetData;
      expect(JSON.stringify([usageEvents, snapshots])).toBe(original);
      return result.perProvider.codex;
    };
    expect((await forecast([start - 1, measurement + 1])).forecast.primaryKind).not.toBe("profile");
    expect((await forecast(["2026-09-05T15:11:13.999+02:00", "invalid"])).forecast.primaryKind).not.toBe("profile");
    expect((await forecast(["2026-09-05T15:11:14+02:00"])).forecast.primaryKind).toBe("profile");
    expect((await forecast(["2026-09-05T13:11:14Z"])).forecast.primaryKind).toBe("profile");
    const valid = await forecast([start, measurement]);
    expect(valid.forecast.primaryKind).toBe("profile");
    expect(valid.remaining.projected[0]).toEqual({ x: measurement, y: 67 });
    const bonus = [weeklyOnlySnapshot(new Date(start + 300000).toISOString(), 40),
      weeklyOnlySnapshot(new Date(start + 600000).toISOString(), 0)];
    const reset = await forecast([start + 599999], bonus);
    expect(reset.remaining.bonuses).toEqual([start + 600000]);
    expect(reset.forecast.primaryKind).not.toBe("profile");
    expect((await forecast([start + 600001], bonus)).forecast.primaryKind).toBe("profile");
  });

  it("builds a weekly series from weekly-only snapshots", async () => {
    const data = await buildData([
      weeklyOnlySnapshot("2026-09-05T21:00:00.000Z", 60),
      weeklyOnlySnapshot("2026-09-05T21:30:00.000Z", 75),
      weeklyOnlySnapshot("2026-09-05T22:00:00.000Z", 92),
    ]);

    const codex = data.perProvider.codex;
    expect(codex.hasSeriesData).toBe(true);
    expect(codex.series.points.map((p) => p.weeklyPct)).toEqual([60, 75, 92]);
    // Ohne 5h-Fenster gibt es weder Reset-Marker noch eine Fenster-Umrechnung.
    expect(codex.series.fiveHourResets).toEqual([]);
    expect(codex.currentUsage).toBeNull();
  });

  it("breaks the line at a reset instead of drawing a drop", async () => {
    const data = await buildData([
      weeklyOnlySnapshot("2026-09-05T20:30:00.000Z", 88),
      weeklyOnlySnapshot("2026-09-05T21:00:00.000Z", 92),
      // Kulanz-/eingelöster Reset: Verbrauch fällt auf ~0.
      weeklyOnlySnapshot("2026-09-05T21:30:00.000Z", 1),
      weeklyOnlySnapshot("2026-09-05T22:00:00.000Z", 6),
    ]);

    // Der Null-Punkt unterbricht Linie und Fläche am Reset (spanGaps: false).
    const values = data.perProvider.codex.series.points.map((p) => p.weeklyPct);
    expect(values).toEqual([88, 92, null, 1, 6]);
  });

  it("ignores snapshots from a different plan tier", async () => {
    const data = await buildData([
      { ...weeklyOnlySnapshot("2026-09-05T21:00:00.000Z", 40), planType: "team" },
      weeklyOnlySnapshot("2026-09-05T21:30:00.000Z", 75),
    ]);

    expect(data.perProvider.codex.series.points.map((p) => p.weeklyPct)).toEqual([75]);
  });

  it("still forecasts from the weekly window alone", async () => {
    const data = await buildData([
      weeklyOnlySnapshot("2026-09-05T21:30:00.000Z", 60),
      weeklyOnlySnapshot("2026-09-05T22:00:00.000Z", 92),
    ]);

    expect(data.perProvider.codex.forecast).toBeDefined();
  });
});

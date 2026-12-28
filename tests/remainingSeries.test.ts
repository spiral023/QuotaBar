import { describe, expect, it } from "vitest";
import { measureRemaining, projectRemaining } from "../src/main/remainingSeries";
import type { SnapshotEvent } from "../src/main/debugEvents";
import type { WindowBudgetProviderInput } from "../src/main/analyticsWorker";
import type { WeeklyForecastResult } from "../src/main/weeklyForecast";

const now = Date.parse("2026-07-14T11:03:21Z");
function buildRemainingSeries(rows: SnapshotEvent[], input: WindowBudgetProviderInput, time: number, fc: WeeklyForecastResult) {
  return projectRemaining(measureRemaining(rows, input, time), time, fc);
}
const minute = 60000;
const day = 1440 * minute;
const end = now + 3 * day;
const resetsAt = new Date(end).toISOString();
const at = (offset: number) => new Date(now + offset * minute).toISOString();
const live: WindowBudgetProviderInput = {
  provider: "codex", weeklyResetsAt: resetsAt, weeklyUsedPercent: 33, measuredAt: at(-3),
  windowsPerWeek: null, planType: "team", pace: null, burnRatePctPerHour: null,
};
const forecast: WeeklyForecastResult = {
  primaryAt: null, primaryKind: "profile", confidence: "high", reason: "profile", primaryLastsUntilReset: true,
  burnRateLastsUntilReset: null, burnRateAt: null, projection: [{ t: now, weeklyPct: 33 }, { t: end, weeklyPct: 77 }],
};
const row = (offset: number, usedPercent: number, overrides?: Partial<SnapshotEvent>): SnapshotEvent => ({
  kind: "snapshot", provider: "codex", status: "ok", planType: "team", fetchedAt: at(offset),
  windows: [{ name: "weekly", usedPercent, resetsAt }], ...overrides,
});

describe("weekly remaining quota", () => {
  it("uses the last successful timestamp without inventing a point at now, and projects from there", () => {
    const rows = [row(-20, 32), row(-21, 31), row(-3, 32)];
    const original = JSON.stringify(rows);
    const series = buildRemainingSeries(rows, live, now, forecast);
    expect(series.actual.at(-1)).toEqual({ x: now - 3 * minute, y: 67 });
    expect(series.actual.some(p => p.x === now)).toBe(false);
    expect(series.guide).toEqual([{ x: end - 7 * day, y: 100 }, { x: end, y: 0 }]);
    expect(series.projected).toEqual([{ x: now - 3 * minute, y: 67 }, { x: end, y: 23 }]);
    expect(JSON.stringify(rows)).toBe(original);
  });

  it("breaks at failed readings and long absences, labels a real bonus, and skips an isolated spike", () => {
    const rows = [row(-240, 26), row(-230, 100), row(-220, 28), row(-210, 0), row(-180, 8),
      row(-170, 8, { status: "stale" }), row(-160, 10), row(-15, 30)];
    const series = buildRemainingSeries(rows, live, now, forecast);
    expect(series.actual.map(p => p.y)).toEqual([74, 72, null, 100, 92, null, 90, null, 70, 67]);
    expect(series.bonuses).toEqual([Date.parse(at(-210))]);
    expect(series.gaps).toBe(2);
  });

  it("excludes other plans, invalid times, bogus percentages, a different interval and future points", () => {
    const rows = [row(-60, 60, { planType: "pro" }), row(-45, 80, { provider: "claude" }),
      row(-12, 3, { fetchedAt: "invalid" }), row(-36, 200), row(-30, -1), row(-24, NaN),
      row(-18, 30, { windows: [{ name: "weekly", usedPercent: 30, resetsAt: at(90) }] }),
      row(-9, 29), row(-1, 80), row(1, 40)];
    expect(buildRemainingSeries(rows, live, now, forecast).actual.map(p => p.y)).toEqual([71, 67]);
  });

  it("shows a verified zero or full balance and stops a stale or outdated series at the measurement", () => {
    const stale = buildRemainingSeries([], { ...live, stale: true, weeklyUsedPercent: 100 }, now, forecast);
    expect(stale.actual).toEqual([{ x: Date.parse(at(-3)), y: 0 }]);
    expect(stale.projected).toEqual([]);
    const late = buildRemainingSeries([], { ...live, measuredAt: at(-61), weeklyUsedPercent: 0 }, now, forecast);
    expect(late.actual[0].y).toBe(100);
    expect(late.projected).toEqual([]);
    expect(late.outdated).toBe(true);
    expect(buildRemainingSeries([], { ...live, measuredAt: undefined }, now, forecast).actual).toEqual([]);
  });

  it("does not guess a reset or project an uncertain or expired forecast", () => {
    for (const reset of [null, at(-60), at(8 * 1440), "invalid"]) {
      const result = buildRemainingSeries([], { ...live, weeklyResetsAt: reset }, now, forecast);
      expect(result.guide).toEqual([]);
      expect(result.projected).toEqual([]);
    }
    const insufficient = { ...forecast, reason: "insufficient-data" as const };
    expect(buildRemainingSeries([], live, now, insufficient).projected).toEqual([]);
    const linear = { ...forecast, primaryKind: "linear" as const, projection: undefined, primaryLastsUntilReset: false, primaryAt: at(120) };
    expect(buildRemainingSeries([], live, now, linear).projected.at(-1)).toEqual({ x: Date.parse(at(120)), y: 0 });
  });

  it("bounds chart density for frequent polling and preserves the exact first and last observation", () => {
    const rows = Array.from({ length: 20000 }, (_, i) => row(-5000 + i / 4, i / 1000));
    const series = buildRemainingSeries(rows, live, now, forecast);
    expect(series.actual.length).toBeLessThan(1100);
    expect(series.actual[0].x).toBe(Date.parse(at(-5000)));
    expect(series.actual.at(-1)?.x).toBe(Date.parse(at(-3)));
  });

  it("breaks at missing weekly readings and keeps endpoints even within one bucket", () => {
    const readings = [row(-11, 12), row(-10.8, 13), row(-10.6, 14), row(-10.5, 0, { windows: [] }),
      row(-10.4, 17), row(-10.3, 18), row(-10.2, 19)];
    const series = buildRemainingSeries(readings, live, now, forecast);
    expect(series.gaps).toBe(1);
    const gap = series.actual.findIndex(p => p.y === null);
    expect(series.actual[gap - 1]).toEqual({ x: Date.parse(at(-10.6)), y: 86 });
    expect(series.actual[gap + 1]).toEqual({ x: Date.parse(at(-10.4)), y: 83 });
    expect(series.actual.at(-1)).toMatchObject({ y: 67 });
  });

  it("skips invalid or reversing projections, and stops at depletion", () => {
    const projection = [{ t: now + minute, weeklyPct: 20 }, { t: now + 2 * minute, weeklyPct: 50 },
      { t: now + minute, weeklyPct: 70 }, { t: now + 3 * minute, weeklyPct: 100 }, { t: end, weeklyPct: 100 },
      { t: Infinity, weeklyPct: 100 }, { t: end + minute, weeklyPct: 100 }];
    const series = buildRemainingSeries([], live, now, { ...forecast, projection });
    expect(series.projected.map(p => p.y)).toEqual([67, 50, 0]);
    expect(buildRemainingSeries([], live, now, { ...forecast, confidence: "none" }).projected).toEqual([]);
    expect(buildRemainingSeries([], live, now, { ...forecast, projection: [] }).projected).toEqual([]);
  });

  it("does not mistake an isolated spike for a bonus or erase a measured surge across a long gap", () => {
    const series = buildRemainingSeries([row(-170, 15), row(-160, 100), row(-14, 29)], live, now, forecast);
    expect(series.actual.map(p => p.y)).toEqual([85, 0, null, 71, 67]);
    expect(series.gaps).toBe(1);
    expect(series.bonuses).toHaveLength(0);
  });
});

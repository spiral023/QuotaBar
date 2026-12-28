import type { SnapshotEvent } from "./debugEvents";
import type { WindowBudgetProviderInput } from "./analyticsWorker";
import type { WeeklyForecastResult } from "./weeklyForecast";
import { GAP_THRESHOLD_MS, WEEKLY_RESET_DROP_PCT } from "./windowBudgetSeries";
import { isBonusReset, isTransientWeeklySpike, NEW_WINDOW_ADVANCE_MIN_MS, WEEKLY_SPIKE_DELTA_PCT, type WeeklyPoint } from "../usage/weeklyTransition";

const WEEK = 7 * 86400000;
const resolution = 5 * 60000;

interface Point { x: number; y: number }
export interface RemainingSeries {
  actual: { x: number; y: number | null }[];
  projected: Point[];
  guide: Point[];
  bonuses: number[];
  gaps: number;
  outdated: boolean;
}

function percent(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;
}

/** All analysis happens on read. No synthetic observations at bucket boundaries,
 * at the current time, or in the gap between a failed request and recovery. */
export function measureRemaining(rows: readonly SnapshotEvent[], input: WindowBudgetProviderInput, now: number): RemainingSeries {
  const end = Date.parse(input.weeklyResetsAt ?? "");
  const known = end > now && end <= now + WEEK;
  const start = known ? end - WEEK : now - WEEK;
  const measured = Date.parse(input.measuredAt ?? "");
  const verified = measured >= start && measured <= now && percent(input.weeklyUsedPercent);
  const until = verified ? measured : now;
  const result: RemainingSeries = {
    actual: [], bonuses: [], gaps: 0, projected: [],
    guide: known ? [{ x: start, y: 100 }, { x: end, y: 0 }] : [],
    outdated: !!input.stale || !verified || now - measured > GAP_THRESHOLD_MS,
  };
  const observations = new Map<number, WeeklyPoint | null>();
  for (const row of rows) {
    if (row.provider !== input.provider) continue;
    const t = Date.parse(row.fetchedAt);
    if (!Number.isFinite(t) || t < start || t > until) continue;
    // Some failure snapshots have no plan. Preserve their gap without adding usage.
    if (row.status !== "ok") {
      if (!observations.has(t) && (!input.planType || !row.planType || row.planType === input.planType)) observations.set(t, null);
      continue;
    }
    if (input.planType && row.planType !== input.planType) continue;
    const weekly = row.windows.find(w => w.name === "weekly");
    if (!percent(weekly?.usedPercent)) {
      if (!observations.has(t)) observations.set(t, null);
      continue;
    }
    const at = Date.parse(weekly.resetsAt ?? "");
    if (known && weekly.resetsAt && (!Number.isFinite(at) || Math.abs(end - at) >= NEW_WINDOW_ADVANCE_MIN_MS)) continue;
    const five = row.windows.find(w => w.name === "fiveHour");
    observations.set(t, { ts: row.fetchedAt, weeklyPct: weekly.usedPercent,
      weeklyResetsAt: weekly.resetsAt ?? null, fivePct: five?.usedPercent });
  }
  if (verified) observations.set(measured, {
    ts: input.measuredAt, weeklyPct: input.weeklyUsedPercent, weeklyResetsAt: input.weeklyResetsAt,
  });
  const samples = [...observations].sort(([a], [b]) => a - b);
  let prev: WeeklyPoint | undefined;
  let previousTime = 0;
  let interrupted = false;
  let segmentStart = 0;
  for (let i = 0; i < samples.length; i++) {
    const [x, current] = samples[i];
    if (!current) { interrupted = true; continue; }
    const next = samples[i + 1]?.[1];
    if (prev && next && !interrupted && x - previousTime <= GAP_THRESHOLD_MS && samples[i + 1][0] - x <= GAP_THRESHOLD_MS
        && isTransientWeeklySpike(prev, current) && current.weeklyPct - next.weeklyPct > WEEKLY_SPIKE_DELTA_PCT) continue;
    if (prev) {
      const gap = interrupted || x - previousTime > GAP_THRESHOLD_MS;
      const bonus = current.weeklyResetsAt && isBonusReset(prev, current);
      if (gap || bonus || prev.weeklyPct - current.weeklyPct > WEEKLY_RESET_DROP_PCT) {
        if (gap) result.gaps++;
        if (bonus) result.bonuses.push(x);
        result.actual.push({ x: (previousTime + x) / 2, y: null });
        segmentStart = result.actual.length;
      }
    }
    const point = { x, y: 100 - current.weeklyPct };
    // Reduce density only inside an uninterrupted segment. Keep exact timestamps
    // and both endpoints, including observations adjacent to gaps and resets.
    if (result.actual.length > segmentStart + 1 && Math.floor(previousTime / resolution) === Math.floor(x / resolution)) {
      result.actual[result.actual.length - 1] = point;
    } else result.actual.push(point);
    previousTime = x;
    prev = current;
    interrupted = false;
  }
  return result;
}

export function projectRemaining(result: RemainingSeries, now: number, forecast: WeeklyForecastResult): RemainingSeries {
  const end = result.guide.at(-1)?.x;
  const lastPoint = result.actual.at(-1);
  if (result.outdated || !end || !lastPoint?.y || forecast.reason === "insufficient-data" || forecast.confidence === "none") return result;
  const anchor = { x: lastPoint.x, y: lastPoint.y };
  const projection = [anchor];
  for (const p of forecast.projection ?? []) {
    if (p.t <= now || p.t > end || !Number.isFinite(p.t) || !percent(p.weeklyPct)) continue;
    const last = projection[projection.length - 1];
    if (p.t > last.x && 100 - p.weeklyPct <= last.y) projection.push({ x: p.t, y: 100 - p.weeklyPct });
    if (projection.at(-1)?.y === 0) break;
  }
  if (projection.length === 1 && forecast.primaryAt && !forecast.primaryLastsUntilReset) {
    const x = Date.parse(forecast.primaryAt);
    if (x > now && x <= end) projection.push({ x, y: 0 });
  }
  return projection.length > 1 ? { ...result, projected: projection } : result;
}

import type { UsagePace } from "../usage/usagePace";
import type { BackfillDayRecord } from "../reports/types";

const DAY_MS = 24 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;
const PROFILE_DAYS = 28;
const MIN_PROFILE_WEEKS = 2;

export interface WeeklyProfile {
  /** Index 0 = Sonntag … 6 = Samstag (Date.getUTCDay) */
  avgTokensPerWeekday: number[];
  weeksOfData: number;
}

/**
 * Typical token volume per weekday from recent backfill daily totals. Missing
 * days count as 0, but the divisor is the actual weekday count in the window.
 */
export function buildWeeklyProfile(records: BackfillDayRecord[], provider: "claude" | "codex", now: Date): WeeklyProfile {
  const sinceMs = now.getTime() - PROFILE_DAYS * DAY_MS;
  const totals = new Array<number>(7).fill(0);
  const counts = new Array<number>(7).fill(0);
  const weeks = new Set<number>();
  let firstProfileDay = startOfUtcDay(sinceMs);
  if (firstProfileDay < sinceMs) firstProfileDay += DAY_MS;
  for (let t = firstProfileDay; t <= startOfUtcDay(now.getTime()); t += DAY_MS) {
    counts[new Date(t).getUTCDay()]++;
  }
  for (const r of records) {
    if (r.provider !== provider) continue;
    const dayMs = new Date(`${r.date}T00:00:00.000Z`).getTime();
    if (Number.isNaN(dayMs) || dayMs < sinceMs || dayMs > now.getTime()) continue;
    totals[new Date(dayMs).getUTCDay()] += r.totalTokens;
    weeks.add(Math.floor(dayMs / (7 * DAY_MS)));
  }
  return {
    avgTokensPerWeekday: totals.map((t, day) => t / Math.max(1, counts[day])),
    weeksOfData: weeks.size,
  };
}

function startOfUtcDay(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export interface WeeklyForecastInput {
  weeklyUsedPercent: number;
  weeklyResetsAt: string | null;
  /** Provider usage between the most recent reset and the last quota measurement. */
  tokensInCurrentWindow: number;
  burnRatePctPerHour: number | null;
  pace: UsagePace | null;
  profile: WeeklyProfile;
  now: Date;
}

export interface WeeklyForecastResult {
  /** Chart points from the same calculation as the primary estimate. */
  projection?: { t: number; weeklyPct: number }[];
  primaryAt: string | null;
  primaryKind: "profile" | "linear";
  primaryLastsUntilReset: boolean;
  /**
   * Vertrauensgrad der Primärprognose: "high" = Wochenprofil (>=2 Wochen Daten),
   * "medium" = lineare Hochrechnung aus der Pace, "none" = keine belastbare Basis.
   */
  confidence: "high" | "medium" | "none";
  /** Begründung der Prognosebasis. */
  reason: "profile" | "linear" | "insufficient-data";
  burnRateAt: string | null;
  /** null = keine Burn-Rate verfügbar */
  burnRateLastsUntilReset: boolean | null;
}

export function computeWeeklyForecast(input: WeeklyForecastInput): WeeklyForecastResult {
  const nowMs = input.now.getTime();
  const parsedReset = input.weeklyResetsAt ? new Date(input.weeklyResetsAt).getTime() : NaN;
  const resetMs = Number.isNaN(parsedReset) ? null : parsedReset;

  // Sekundär: aktuelle Burn-Rate, linear hochgerechnet
  let burnRateAt: string | null = null;
  let burnRateLastsUntilReset: boolean | null = null;
  if (input.burnRatePctPerHour !== null) {
    if (input.burnRatePctPerHour > 0 && input.weeklyUsedPercent < 100) {
      const atMs = nowMs + ((100 - input.weeklyUsedPercent) / input.burnRatePctPerHour) * HOUR_MS;
      if (resetMs !== null && atMs >= resetMs) {
        burnRateLastsUntilReset = true;
      } else {
        burnRateAt = new Date(atMs).toISOString();
        burnRateLastsUntilReset = false;
      }
    } else {
      burnRateLastsUntilReset = true;
    }
  }

  // Primär: Wochenprofil — stündliche Simulation bis zum Reset
  const profileUsable = input.profile.weeksOfData >= MIN_PROFILE_WEEKS
    && input.tokensInCurrentWindow > 0
    && input.weeklyUsedPercent > 0
    && input.weeklyUsedPercent < 100
    && resetMs !== null && resetMs > nowMs && resetMs - nowMs <= 168 * HOUR_MS
    && input.profile.avgTokensPerWeekday.some((t) => t > 0);
  if (profileUsable) {
    const pctPerToken = input.weeklyUsedPercent / input.tokensInCurrentWindow;
    let pct = input.weeklyUsedPercent;
    const projection = [{ t: nowMs, weeklyPct: pct }];
    for (let t = nowMs; t < resetMs!;) {
      // A partial hour crossing UTC midnight uses two different weekday rates.
      const end = Math.min(t + HOUR_MS, startOfUtcDay(t) + DAY_MS, resetMs!);
      const hourly = pctPerToken * input.profile.avgTokensPerWeekday[new Date(t).getUTCDay()] / 24;
      // Only charge the fraction of the last hour before reset. A limit
      // reached exactly at reset lasts for the entire current window.
      const limitAt = hourly > 0 ? t + Math.round((100 - pct) / hourly * HOUR_MS) : Infinity;
      if (limitAt <= end && limitAt < resetMs!) {
        projection.push({ t: limitAt, weeklyPct: 100 });
        return {
          projection,
          primaryAt: new Date(limitAt).toISOString(),
          primaryKind: "profile",
          primaryLastsUntilReset: false,
          confidence: "high",
          reason: "profile",
          burnRateAt,
          burnRateLastsUntilReset,
        };
      }
      pct += hourly * (end - t) / HOUR_MS;
      projection.push({ t: end, weeklyPct: Math.min(100, pct) });
      t = end;
    }
    return { projection, primaryAt: null, primaryKind: "profile", primaryLastsUntilReset: true, confidence: "high", reason: "profile", burnRateAt, burnRateLastsUntilReset };
  }

  // Fallback: lineare Pace (Wochen-Durchschnitt seit Fensterbeginn)
  if (input.pace) {
    if (input.pace.willLastToReset || input.pace.etaSeconds === null) {
      const elapsedPct = input.pace.expectedUsedPercent;
      const projection = resetMs !== null && resetMs > nowMs && elapsedPct > 0
        ? [{ t: nowMs, weeklyPct: input.weeklyUsedPercent },
          { t: resetMs, weeklyPct: Math.min(100, input.weeklyUsedPercent * 100 / elapsedPct) }]
        : undefined;
      return { projection, primaryAt: null, primaryKind: "linear", primaryLastsUntilReset: true, confidence: "medium", reason: "linear", burnRateAt, burnRateLastsUntilReset };
    }
    return {
      primaryAt: new Date(nowMs + input.pace.etaSeconds * 1000).toISOString(),
      primaryKind: "linear",
      primaryLastsUntilReset: false,
      confidence: "medium",
      reason: "linear",
      burnRateAt,
      burnRateLastsUntilReset,
    };
  }
  return { primaryAt: null, primaryKind: "linear", primaryLastsUntilReset: false, confidence: "none", reason: "insufficient-data", burnRateAt, burnRateLastsUntilReset };
}

import type { PlanPeriod } from "../config/settings";
import type { FxLookup } from "./fx-fetcher";
import { nextDateKey, zonedHourKey, zonedMidnightMs } from "../shared/zonedDate";

export interface BillingInterval { startMs: number; endMs: number }

function daysInLocalMonth(day: string): number {
  const date = new Date(`${day}T00:00:00`);
  if (Number.isNaN(date.getTime())) return 30;
  return new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
}

export function dailySubCostUSD(
  plans: PlanPeriod[], provider: "claude" | "codex", day: string, fx: FxLookup,
  interval?: BillingInterval, timeZone?: string,
): number {
  if (plans.length === 0) return 0;
  const tomorrow = nextDateKey(day);
  const start = timeZone ? zonedMidnightMs(day, timeZone) : Date.parse(`${day}T00:00:00`);
  const end = timeZone ? zonedMidnightMs(tomorrow, timeZone) : Date.parse(`${tomorrow}T00:00:00`);
  const since = Math.max(start, interval?.startMs ?? start);
  const until = Math.min(end, interval?.endMs ?? end);
  if (until <= since) return 0;
  let sum = 0;
  for (const p of plans) {
    if (p.provider !== provider) continue;
    const from = Math.max(since, Date.parse(p.startsAt));
    const to = p.endsAt ? Math.min(until, Date.parse(p.endsAt)) : until;
    if (to <= from) continue;
    const perDay = (p.amount / daysInLocalMonth(day)) * ((to - from) / (end - start));
    sum += p.currency === "EUR" ? perDay * fx.rate("EURUSD", day).value : perDay;
  }
  return sum;
}

export function periodSubCostUSD(
  plans: PlanPeriod[], provider: "claude" | "codex",
  sinceDay: string, untilDay: string, fx: FxLookup,
  interval?: BillingInterval,
): number {
  if (plans.length === 0) return 0;
  let sum = 0;
  for (const day of eachLocalDay(sinceDay, untilDay)) {
    sum += dailySubCostUSD(plans, provider, day, fx, interval);
  }
  return sum;
}

export interface PlanChangePoint { day: string; hour: string; provider: "claude" | "codex"; label: string; }

export function planChangePoints(
  plans: PlanPeriod[], provider: "claude" | "codex",
  sinceDay: string, untilDay: string, timeZone = "UTC",
): PlanChangePoint[] {
  const mine = plans.filter(p => p.provider === provider);
  const pts: PlanChangePoint[] = [];
  function add(at: number, label: string) {
    if (!Number.isFinite(at)) return;
    const hour = zonedHourKey(new Date(at), timeZone);
    const day = hour.slice(0, 10);
    if (day >= sinceDay && day <= untilDay) pts.push({ day, hour, provider, label });
  }
  for (const p of mine) {
    // A switch ends one plan at the exact instant the replacement starts.
    const start = Date.parse(p.startsAt);
    const ended = mine.find(q => q.id !== p.id && q.endsAt && Date.parse(q.endsAt) === start);
    const overlapping = mine.some(q => Date.parse(q.startsAt) < start && (!q.endsAt || Date.parse(q.endsAt) > start));
    add(start, ended ? `${ended.name} → ${p.name}` : overlapping ? `+ ${p.name}` : p.name);
    if (p.endsAt) {
      const end = Date.parse(p.endsAt);
      const replaced = mine.some(q => q.id !== p.id && Date.parse(q.startsAt) === end);
      if (!replaced) add(end, `${p.name} ends`);
    }
  }
  return pts.sort((a, b) => a.hour.localeCompare(b.hour));
}

function eachLocalDay(sinceDay: string, untilDay: string): string[] {
  const pad = (v: number) => String(v).padStart(2, "0");
  const start = new Date(`${sinceDay}T00:00:00`);
  const end = new Date(`${untilDay}T00:00:00`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return [];
  const days: string[] = [];
  for (let i = 0; i < 100_000; i++) {
    const d = new Date(start); d.setDate(d.getDate() + i);
    if (d > end) break;
    days.push(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
  }
  return days;
}

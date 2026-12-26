import type { ResetInventory } from "./types";

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function instant(value: unknown): number {
  if (typeof value === "string" && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value)) return Date.parse(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1e9 && value < 1e13) {
    return value < 1e11 ? value * 1000 : value;
  }
  return NaN;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 50;
}

export function claudeResetInventory(value: unknown, now = Date.now()): ResetInventory | undefined {
  const block = record(value);
  if (block?.eligible !== true || !Array.isArray(block.grants) || block.grants.length > 200) return;
  const expiries: string[] = [];
  for (const raw of block.grants) {
    const grant = record(raw);
    if (!grant || grant.paused === true || grant.resets_left === 0) continue;
    const start = instant(grant.starts_at);
    const end = instant(grant.ends_at);
    if (grant.paused !== false || !count(grant.resets_left) || !count(grant.resets_total)
        || grant.resets_left > grant.resets_total || !(start < end)) return;
    if (start > now || end <= now) continue;
    for (let i = 0; i < grant.resets_left; i++) expiries.push(new Date(end).toISOString());
    if (expiries.length > 50) return;
  }
  return { count: expiries.length, expiries: expiries.sort() };
}

export function codexResetInventory(value: unknown, now = Date.now()): ResetInventory | undefined {
  const block = record(value);
  if (!block || !count(block.available_count)) return;
  if (!Array.isArray(block.credits)) return { count: block.available_count, expiries: [] };
  if (block.credits.length > 200) return;
  const expiries: string[] = [];
  let expired = 0;
  let available = 0;
  for (const raw of block.credits) {
    const credit = record(raw);
    if (credit?.status !== "available") continue;
    available++;
    const end = instant(credit.expires_at);
    if (end <= now) expired++;
    else if (end > now) expiries.push(new Date(end).toISOString());
  }
  if (available > block.available_count) return;
  return { count: block.available_count - expired, expiries: expiries.sort() };
}

import type { LiveAmount, ScopedLimit, UsageSnapshot } from "./types";

type Row = Record<string, unknown>;
type Extras = Pick<UsageSnapshot, "amounts" | "scopedLimits">;
const HOUR = 3600;
const WEEK = 168 * HOUR;

function row(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
}

function number(value: unknown): number | undefined {
  if (typeof value === "string" && value.length <= 48 && /^\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value.trim());
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
    ? value : undefined;
}

export function quotaDate(value: unknown): string | undefined {
  const numeric = number(value);
  let ms: number;
  if (numeric !== undefined) {
    ms = numeric * (numeric < 1e10 ? 1000 : 1);
  } else {
    if (typeof value !== "string" || value.length > 64) return;
    const iso = value.trim();
    const day = iso.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}(?:$|[T ])/i.test(iso)) return;
    // Date.parse silently rolls invalid calendar dates into the next month.
    const midnight = Date.parse(day);
    if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day) return;
    ms = Date.parse(iso);
  }
  if (!Number.isFinite(ms) || ms <= 0 || ms >= 253402300800000) return;
  return new Date(ms).toISOString();
}

function reset(data: Row) {
  const resetsAt = quotaDate(data.resets_at ?? data.reset_at ?? data.resetsAt ?? data.resetAt);
  return resetsAt ? { resetsAt } : {};
}

function label(value: unknown) {
  if (typeof value !== "string" || value.length > 80) return;
  const name = value.trim().replace(/ +/g, " ");
  return /^[\p{L}\p{N}][\p{L}\p{N} ._+()/-]{0,47}$/u.test(name) ? name : undefined;
}

function collection() {
  const limits = new Map<string, ScopedLimit>();
  const amounts: LiveAmount[] = [];
  function add(name: string | undefined, source: Row | undefined, fallback: number) {
    if (!source || !name || limits.size >= 32) return;
    const value = number(source.used_percent ?? source.usage_percent ?? source.percent ?? source.utilization);
    if (value === undefined) return;
    const given = number(source.limit_window_seconds ?? source.windowSeconds);
    const windowSeconds = given && given <= 366 * 86400 && Number.isInteger(given) ? given : fallback;
    const id = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-") + "-" + windowSeconds;
    const usedPercent = Math.min(100, value);
    const previous = limits.get(id);
    const next = { id, label: name, windowSeconds, usedPercent, ...reset(source) };
    if (!previous || usedPercent > previous.usedPercent
        || usedPercent === previous.usedPercent && next.resetsAt && !previous.resetsAt) limits.set(id, next);
  }
  function finish(): Extras {
    const scopedLimits = [...limits.values()].sort((a, b) => b.usedPercent - a.usedPercent || a.id.localeCompare(b.id));
    return { ...(scopedLimits.length ? { scopedLimits } : {}), ...(amounts.length ? { amounts } : {}) };
  }
  return { add, amounts, finish };
}

function spending(data: Row, kind: "extra" | "monthly"): LiveAmount | undefined {
  if (data.is_enabled === false || data.isEnabled === false) return;
  const extra = kind === "extra";
  const divisor = extra ? 100 : 1;
  const used = number(extra ? data.used_credits ?? data.usedCredits : data.used);
  const cap = extra ? ("monthly_limit" in data ? data.monthly_limit : data.monthlyLimit) : data.limit;
  const limit = number(cap);
  const currency = typeof data.currency === "string" ? data.currency.trim().toUpperCase() : "";
  const unit = extra ? (/^[A-Z]{3}$/.test(currency) ? currency : "USD") : "credits";
  if (used === undefined && limit === undefined && cap !== null) return;
  return {
    kind, unit, ...reset(data),
    ...(used !== undefined ? { used: used / divisor } : {}),
    ...(limit !== undefined ? { limit: limit / divisor } : cap === null ? { limit: null } : {}),
  };
}

/** The live usage response is sufficient. Never contact an extra account or billing endpoint. */
export function codexExtras(root: Row): Extras {
  const { add, amounts, finish } = collection();
  const entries = root.additional_rate_limits ?? root.additionalRateLimits;
  if (Array.isArray(entries)) for (const raw of entries.slice(0, 100)) {
    const item = row(raw);
    const rate = row(item?.rate_limit ?? item?.rateLimit);
    if (!rate) continue;
    const name = label(item?.limit_name ?? item?.limitName);
    const feature = label(item?.metered_feature ?? item?.meteredFeature);
    const display = /\bspark\b/i.test([name, feature].join(" ").replaceAll("_", " ")) ? "Spark" : name ?? feature;
    add(display, row(rate.primary_window ?? rate.primaryWindow), 5 * HOUR);
    add(display, row(rate.secondary_window ?? rate.secondaryWindow), WEEK);
  }
  const credits = row(root.credits);
  if (credits) {
    const balance = number(credits.balance);
    const available = credits.has_credits ?? credits.hasCredits;
    const unlimited = credits.unlimited === true;
    const expiresAt = quotaDate(credits.expires_at ?? credits.expiresAt);
    if (balance !== undefined || unlimited || typeof available === "boolean") {
      amounts.push({
        kind: "balance", unit: "credits",
        ...(balance !== undefined ? { balance } : {}),
        ...(typeof available === "boolean" ? { available } : {}),
        ...(unlimited ? { unlimited } : {}), ...(expiresAt ? { expiresAt } : {}),
      });
    }
  }
  for (const group of [root, row(root.rate_limit ?? root.rateLimit), row(root.spend_control ?? root.spendControl)]) {
    const individual = row(group?.individual_limit ?? group?.individualLimit);
    const monthly = individual && spending(individual, "monthly");
    if (monthly) { amounts.push(monthly); break; }
  }
  return finish();
}

export function claudeExtras(root: Row): Extras {
  const { add, amounts, finish } = collection();
  const names: Record<string, string> = {
    seven_day_opus: "Opus", seven_day_sonnet: "Sonnet", seven_day_haiku: "Haiku", seven_day_fable: "Fable",
    seven_day_oauth_apps: "OAuth apps", seven_day_routines: "Routines", seven_day_claude_routines: "Routines",
    seven_day_cowork: "Cowork", sevenDayOpus: "Opus", sevenDaySonnet: "Sonnet", sevenDayOAuthApps: "OAuth apps",
  };
  for (const [key, name] of Object.entries(names)) add(name, row(root[key]), WEEK);
  if (Array.isArray(root.limits)) for (const raw of root.limits.slice(0, 100)) {
    const item = row(raw);
    if (item?.kind !== "weekly_scoped" || item.group !== "weekly") continue;
    const model = row(row(item.scope)?.model);
    const name = label(model?.display_name ?? model?.displayName) ?? label(model?.id);
    if (!name || [name, model?.id].some(v => typeof v === "string" && /^all([ _-]models)?$/i.test(v))) continue;
    add(name.replace(/^Claude (?=Sonnet$|Opus$|Haiku$|Fable$)/i, ""), item, WEEK);
  }
  const extra = row(root.extra_usage ?? root.extraUsage);
  const amount = extra && spending(extra, "extra");
  if (amount) amounts.push(amount);
  return finish();
}

export function limitPeriod(seconds: number): string {
  if (seconds === WEEK) return "Weekly";
  if (seconds % 86400 === 0) return `${seconds / 86400}d`;
  if (seconds % HOUR === 0) return `${seconds / HOUR}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

export function formatLimit(value: number): string {
  return value > 99 && value < 100 ? ">99%" : value > 0 && value < 0.1 ? "<0.1%" : Number(value.toFixed(1)) + "%";
}

export function scopedNotice(snapshot: UsageSnapshot, general: boolean) {
  // Show the tightest exception in the compact menu. Live lists every interval.
  const item = snapshot.scopedLimits?.[0];
  if (!item || general && item.usedPercent < 80) return;
  return { text: item.label + " " + formatLimit(item.usedPercent) + " used", period: limitPeriod(item.windowSeconds),
    usedPercent: item.usedPercent };
}

export function amountText(amount: LiveAmount): string {
  const fmt = (v: number) => v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  if (amount.kind === "balance") {
    if (amount.unlimited) return "Unlimited credits";
    if (amount.balance !== undefined) return fmt(amount.balance) + " credits";
    return amount.available === false ? "No credits available" : "Balance unavailable";
  }
  const label = amount.kind === "extra" ? "Extra usage" : "Monthly credits";
  const used = amount.used === undefined ? "Usage unknown" : fmt(amount.used) + " " + amount.unit + " used";
  const cap = amount.limit === null ? "No cap" : amount.limit === undefined ? "Cap unknown"
    : "Cap " + fmt(amount.limit) + " " + amount.unit;
  return [label, used, cap].join(" · ");
}

/** Format at the IPC boundary only. Raw usage and historical records retain their original shape. */
export function liveView(snapshot: UsageSnapshot) {
  const { scopedLimits, amounts } = snapshot;
  if (!scopedLimits && !amounts) return snapshot;
  return {
    ...snapshot,
    ...(scopedLimits && { scopedLimits: scopedLimits.map(item => ({
      ...item, period: limitPeriod(item.windowSeconds), percent: formatLimit(item.usedPercent),
    })) }),
    ...(amounts && { amounts: amounts.map(item => ({ ...item, text: amountText(item) })) }),
  };
}

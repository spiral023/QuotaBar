// Intl.DateTimeFormat construction costs ~100µs and dateParts runs at least
// twice per usage entry — memoize per timezone.
const dateFormatters = new Map<string, Intl.DateTimeFormat>();

function dateFormatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = dateFormatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dateFormatters.set(timezone, formatter);
  }
  return formatter;
}

function datePartsExact(date: Date, timezone: string): { year: number; month: number; day: number } {
  const parts = dateFormatterFor(timezone).formatToParts(date);
  return {
    year: Number(parts.find((part) => part.type === "year")?.value),
    month: Number(parts.find((part) => part.type === "month")?.value),
    day: Number(parts.find((part) => part.type === "day")?.value),
  };
}

// formatToParts allocates a part array per call and runs several times per
// usage entry, which dominates report cost on a large history. A timezone's UTC
// offset is constant within an hour except across a transition, so the offset is
// cached per UTC hour and trusted only when both edges of that hour agree.
//
// The straddling-hour fallback below is defensive: a sweep of every IANA zone
// over 2024-2027 found no transition where an hour-boundary offset changes the
// local *day*, so no current zone reaches it (zones like Australia/Lord_Howe do
// straddle a UTC hour, but far from local midnight). It guards against future
// tzdata changes and pre-1900 LMT offsets, and is therefore not test-covered.
// Results are identical to datePartsExact.
const offsetFormatters = new Map<string, Intl.DateTimeFormat>();

function offsetFormatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = offsetFormatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    });
    offsetFormatters.set(timezone, formatter);
  }
  return formatter;
}

function offsetAt(milliseconds: number, timezone: string): number {
  const parts = offsetFormatterFor(timezone).formatToParts(new Date(milliseconds));
  const value = (type: string): number => Number(parts.find((part) => part.type === type)?.value);
  return Date.UTC(value("year"), value("month") - 1, value("day"), value("hour"), value("minute"), value("second"))
    - Math.floor(milliseconds / 1000) * 1000;
}

const HOUR_MS = 3_600_000;

const offsetByHour = new Map<string, Map<number, number | null>>();

function cachedOffset(milliseconds: number, timezone: string): number | null {
  const hour = Math.floor(milliseconds / HOUR_MS);
  let cached = offsetByHour.get(timezone);
  if (!cached) {
    cached = new Map();
    offsetByHour.set(timezone, cached);
  }
  let offset = cached.get(hour);
  if (offset === undefined) {
    const start = hour * HOUR_MS;
    const atStart = offsetAt(start, timezone);
    offset = atStart === offsetAt(start + HOUR_MS - 1, timezone) ? atStart : null;
    cached.set(hour, offset);
  }
  return offset;
}

export function dateParts(date: Date, timezone: string): { year: number; month: number; day: number } {
  const milliseconds = date.getTime();
  const offset = cachedOffset(milliseconds, timezone);
  if (offset === null) return datePartsExact(date, timezone);
  const local = new Date(milliseconds + offset);
  return { year: local.getUTCFullYear(), month: local.getUTCMonth() + 1, day: local.getUTCDate() };
}

/** Qualify a repeated local hour even when only one occurrence has usage.
 * A/B sorts chronologically for both positive and negative UTC offsets. */
export function zonedHourKey(date: Date, zone: string): string {
  const at = (ms: number) => cachedOffset(ms, zone) ?? offsetAt(ms, zone);
  const ms = date.getTime();
  const offset = at(ms);
  const start = Math.floor((ms + offset) / HOUR_MS) * HOUR_MS;
  const key = new Date(start).toISOString().slice(0, 13).replace("T", " ") + ":00";
  const earlier = at(ms - 24 * HOUR_MS);
  const later = at(ms + 24 * HOUR_MS);
  // Only a backward change can repeat part or all of an hour. Probe both
  // ends to include zones with a half-hour transition such as Lord Howe.
  const other = earlier > offset ? earlier : later < offset ? later : offset;
  if (other === offset || (at(start - other) !== other && at(start - other + HOUR_MS - 1) !== other)) return key;
  const minutes = Math.abs(Math.trunc(offset / 60_000));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${key} ${offset > other ? "A" : "B"} UTC${offset < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

export function zonedDayKey(date: Date, timeZone: string): string {
  const { year, month, day } = dateParts(date, timeZone);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function nextDateKey(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date + 1)).toISOString().slice(0, 10);
}

export function zonedMidnightMs(day: string, timeZone: string): number {
  const target = Date.parse(`${day}T00:00:00Z`);
  let candidate = target;
  for (let i = 0; i < 4; i++) {
    const next = target - offsetAt(candidate, timeZone);
    if (next === candidate) break;
    candidate = next;
  }
  return candidate;
}

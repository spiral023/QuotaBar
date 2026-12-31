import { classifyFiveHourTransition, isBonusReset, isRegularWeeklyReset } from "./weeklyTransition";

interface SnapshotPoint {
  ts: number;
  pct: number;
  resetsAt: string | undefined;
}

function startsNewWindow(provider: string, windowName: string, previous: SnapshotPoint, point: SnapshotPoint): boolean {
  if (point.pct < previous.pct - RESET_DROP_THRESHOLD) return true;
  if (windowName === "fiveHour") {
    return classifyFiveHourTransition(provider, previous, point, point.ts - previous.ts) !== "same";
  }
  if (windowName !== "weekly") return false;
  const before = { weeklyPct: previous.pct, weeklyResetsAt: previous.resetsAt ?? null };
  const after = { weeklyPct: point.pct, weeklyResetsAt: point.resetsAt ?? null };
  const scheduled = Date.parse(previous.resetsAt ?? "");
  return isRegularWeeklyReset(before, after) || isBonusReset(before, after)
    || (previous.ts < scheduled && point.ts >= scheduled);
}

const RESET_DROP_THRESHOLD = 15;
const MAX_POINTS = 8;
const MIN_POINTS = 3;
const MIN_SPAN_MS = 2 * 60 * 1000;

export class BurnRateTracker {
  private readonly history = new Map<string, SnapshotPoint[]>();

  clearProvider(provider: string): void {
    for (const key of this.history.keys()) if (key.startsWith(provider + ":")) this.history.delete(key);
  }

  record(provider: string, windowName: string, pct: number, now: Date, resetsAt?: string): void {
    const key = `${provider}:${windowName}`;
    const arr = this.history.get(key) ?? [];
    const point: SnapshotPoint = { ts: now.getTime(), pct, resetsAt };
    if (arr.length > 0 && startsNewWindow(provider, windowName, arr[arr.length - 1], point)) {
      this.history.set(key, [point]);
      return;
    }
    arr.push(point);
    if (arr.length > MAX_POINTS) arr.shift();
    this.history.set(key, arr);
  }

  getBurnRate(provider: string, windowName: string): number | null {
    const arr = this.history.get(`${provider}:${windowName}`);
    if (!arr || arr.length < MIN_POINTS) return null;
    const recent = arr.slice(-5);
    const first = recent[0];
    const last = recent[recent.length - 1];
    const dtMs = last.ts - first.ts;
    if (dtMs < MIN_SPAN_MS || last.pct < first.pct) return null;
    return ((last.pct - first.pct) / dtMs) * 3_600_000;
  }
}

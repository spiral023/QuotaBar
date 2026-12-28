import { UsageSnapshot } from "../providers/types";

export class UsageStore {
  private readonly snapshots = new Map<string, UsageSnapshot>();

  constructor(initialSnapshots: UsageSnapshot[] = []) {
    for (const snapshot of initialSnapshots) {
      this.snapshots.set(snapshot.provider, snapshot);
    }
  }

  update(nextSnapshots: UsageSnapshot[]): UsageSnapshot[] {
    for (const next of nextSnapshots) {
      const previous = this.snapshots.get(next.provider);
      if (next.status === "error" && (previous?.status === "ok" || previous?.status === "stale")
        && !identityConflict(previous, next)) {
        this.snapshots.set(next.provider, {
          ...previous,
          status: "stale",
          measuredAt: previous.status === "ok" ? previous.updatedAt : previous.measuredAt,
          updatedAt: next.updatedAt,
          errorKind: next.errorKind,
          errorCode: next.errorCode,
          retryAt: next.retryAt,
          errorMessage: next.errorMessage
        });
      } else {
        const dailyBaseline = dailyStart(previous, next);
        this.snapshots.set(next.provider, dailyBaseline ? { ...next, dailyBaseline } : next);
      }
    }
    return this.getAll();
  }

  get(provider: string): UsageSnapshot | undefined {
    return this.snapshots.get(provider);
  }

  getAll(): UsageSnapshot[] {
    return Array.from(this.snapshots.values()).sort((a, b) => a.provider.localeCompare(b.provider));
  }
}

/** Reuse the first reading of the local day only within the same quota cycle. */
function dailyStart(previous: UsageSnapshot | undefined, next: UsageSnapshot): UsageSnapshot["dailyBaseline"] {
  const weekly = next.windows.find(w => w.name === "weekly");
  const used = weekly?.usedPercent;
  if (next.status !== "ok" || !weekly?.resetsAt || typeof used !== "number" || !(used >= 0 && used <= 100)) return;
  const old = previous?.windows.find(w => w.name === "weekly");
  const baseline = previous?.dailyBaseline;
  if (previous && baseline && (previous.status === "ok" || previous.status === "stale")
      && !identityConflict(previous, next) && !identityConflict(next, previous)
      && old?.resetsAt && Math.abs(Date.parse(old.resetsAt) - Date.parse(weekly.resetsAt)) <= 60_000
      && typeof old.usedPercent === "number" && used >= old.usedPercent
      && Number.isFinite(baseline.usedPercent) && baseline.usedPercent >= 0 && baseline.usedPercent <= used
      && Date.parse(baseline.at) <= Date.parse(next.updatedAt)
      && new Date(baseline.at).toDateString() === new Date(next.updatedAt).toDateString()) return baseline;
  return { at: next.updatedAt, usedPercent: used };
}

export function identityConflict(previous: UsageSnapshot, next: UsageSnapshot): boolean {
  const before = previous.identity;
  const after = next.identity;
  return !!((after?.accountId && after.accountId !== before?.accountId)
    || (typeof after?.email === "string" && after.email
      && after.email.toLowerCase() !== String(before?.email ?? "").toLowerCase())
    || (next.planType && previous.planType && next.planType !== previous.planType));
}

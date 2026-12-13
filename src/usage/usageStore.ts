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
          errorMessage: next.errorMessage
        });
      } else {
        this.snapshots.set(next.provider, next);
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

export function identityConflict(previous: UsageSnapshot, next: UsageSnapshot): boolean {
  const before = previous.identity;
  const after = next.identity;
  return !!((after?.accountId && after.accountId !== before?.accountId)
    || (typeof after?.email === "string" && after.email
      && after.email.toLowerCase() !== String(before?.email ?? "").toLowerCase())
    || (next.planType && previous.planType && next.planType !== previous.planType));
}

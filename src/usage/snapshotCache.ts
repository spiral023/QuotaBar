import fs from "node:fs/promises";
import { writeFileAtomic } from "../shared/atomicFile";
import type { UsageSnapshot } from "../providers/types";

export async function loadCachedSnapshots(cachePath: string): Promise<UsageSnapshot[]> {
  try {
    const parsed = JSON.parse(await fs.readFile(cachePath, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isUsageSnapshot).map(withoutLiveDetails);
  } catch {
    return [];
  }
}

function withoutLiveDetails({ resetInventory: _liveOnly, amounts: _amounts, scopedLimits: _limits,
  retryAt: _retry, ...snapshot }: UsageSnapshot): UsageSnapshot {
  return snapshot;
}

export async function saveCachedSnapshots(cachePath: string, snapshots: UsageSnapshot[]): Promise<void> {
  const persisted = snapshots.map(withoutLiveDetails);
  await writeFileAtomic(cachePath, `${JSON.stringify(persisted, null, 2)}\n`, { createParent: true, mode: 0o600 });
}

export function markSnapshotsFromCache(snapshots: UsageSnapshot[], nowIso = new Date().toISOString()): UsageSnapshot[] {
  return snapshots.map((snapshot) => {
    if (snapshot.status !== "ok") return snapshot;
    return {
      ...snapshot,
      status: "stale",
      measuredAt: snapshot.updatedAt,
      updatedAt: nowIso,
      errorMessage: "Showing cached data while refreshing",
    };
  });
}

function isUsageSnapshot(value: unknown): value is UsageSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.provider === "string"
    && typeof record.status === "string"
    && Array.isArray(record.windows)
    && typeof record.updatedAt === "string";
}

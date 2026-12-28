import fs from "node:fs/promises";
import path from "node:path";
import { getUsageSnapshotCachePath } from "../config/paths";
import { isIsoTimestamp } from "../portable/usageEventCodec";
import type { ReportProvider } from "../reports/types";
import { loadCachedSnapshots } from "./snapshotCache";

function timestamp(value: unknown): string | null {
  return typeof value === "string" && isIsoTimestamp(value) ? new Date(value).toISOString() : null;
}

const allowedWindows = new Set(["session", "fiveHour", "weekly", "monthly", "credits"]);

async function readings(file: string) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024 || !(await fs.lstat(path.dirname(file))).isDirectory()) return [];
    return await loadCachedSnapshots(file);
  } catch { return []; }
}

/** Cache-only local contract. Labels are ordinals within the current snapshot, not permanent identities. */
export async function readStatus(file = getUsageSnapshotCachePath(), selected: ReportProvider = "all", now = new Date()) {
  const count = { claude: 0, codex: 0 };
  const providers = [];
  for (const item of await readings(file)) {
    const provider = item.provider;
    if (provider !== "claude" && provider !== "codex" || selected !== "all" && provider !== selected) continue;
    const available = item.status === "ok" || item.status === "stale";
    const measuredAt = available ? timestamp(item.status === "stale" ? item.measuredAt : item.updatedAt) : null;
    const age = measuredAt === null ? null : now.getTime() - Date.parse(measuredAt);
    const ageSeconds = age === null || age < -60_000 ? null : Math.max(0, Math.floor(age / 1000));
    const status = !available ? "unavailable"
      : item.status === "stale" || ageSeconds === null || age === null || age > 600_000 ? "stale" : "ok";
    const account = (provider === "claude" ? "Claude " : "Codex ") + ++count[provider];
    const windows = [];
    const seen = new Set<string>();
    for (const window of available ? item.windows : []) {
      if (!window || !allowedWindows.has(window.name) || seen.has(window.name)) continue;
      const used = window.usedPercent;
      if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) continue;
      seen.add(window.name);
      const tenths = Math.round(used * 10);
      windows.push({ name: window.name, usedPercent: tenths / 10, remainingPercent: (1000 - tenths) / 10,
        resetsAt: timestamp(window.resetsAt) });
    }
    providers.push({ provider, account, status, measuredAt, ageSeconds, windows });
  }
  return { schemaVersion: 1, generatedAt: now.toISOString(), providers };
}

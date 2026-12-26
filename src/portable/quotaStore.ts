import type { PendingTransaction } from "./usageStoreFormat";
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import type { SnapshotEvent } from "../main/debugEvents";
import type { CostFactorResult, UsageStatus, UsageWindow } from "../providers/types";
import type { UsagePace } from "../usage/usagePace";
import { StoreTransaction } from "./storeTransaction";
import { withPortableRootLock } from "./rootLock";

const PARTITION_FILE = /^(\d{4}-\d{2})\.jsonl$/;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const PROVIDERS = new Set(["claude", "codex"]);
const STATUSES = new Set<UsageStatus>(["ok", "not_authenticated", "error", "stale"]);
const WINDOW_NAMES = new Set<UsageWindow["name"]>(["session", "fiveHour", "weekly", "monthly", "credits"]);
const PACE_STAGES = new Set<UsagePace["stage"]>([
  "onTrack", "slightlyAhead", "ahead", "farAhead", "slightlyBehind", "behind", "farBehind",
]);

export interface QuotaSnapshotRange {
  since?: string;
  until?: string;
}

const rootQueues = new Map<string, Promise<void>>();

export async function appendQuotaSnapshots(root: string, snapshots: readonly SnapshotEvent[]): Promise<void> {
  const sanitized = snapshots.map(requireQuotaSnapshot);
  if (sanitized.length === 0) return;
  await exclusive(root, async () => {
    await quotaTransaction(root).recover();
    const incomingByMonth = groupByMonth(sanitized);
    const misplacedByMonth = new Map<string, SnapshotEvent[]>();
    const currentByMonth = new Map<string, SnapshotEvent[]>();
    const originalByMonth = new Map<string, string | undefined>();
    const pending = [...incomingByMonth.keys()];
    const processed = new Set<string>();
    while (pending.length > 0) {
      const month = pending.shift()!;
      if (processed.has(month)) continue;
      processed.add(month);
      const partition = await readPartition(root, month);
      originalByMonth.set(month, partition.contents);
      for (const item of partition.snapshots) {
        const canonicalMonth = monthKey(item.fetchedAt);
        if (canonicalMonth === month) {
          const current = currentByMonth.get(month) ?? [];
          current.push(item);
          currentByMonth.set(month, current);
        } else {
          const misplaced = misplacedByMonth.get(canonicalMonth) ?? [];
          misplaced.push(item);
          misplacedByMonth.set(canonicalMonth, misplaced);
          pending.push(canonicalMonth);
        }
      }
    }
    const writes = new Map<string, string>();
    for (const month of [...processed].sort()) {
      const unique = new Map<string, SnapshotEvent>();
      mergeInto(unique, misplacedByMonth.get(month) ?? []);
      mergeInto(unique, currentByMonth.get(month) ?? []);
      mergeInto(unique, incomingByMonth.get(month) ?? []);
      const contents = serializeSnapshots([...unique.values()]);
      if (contents !== originalByMonth.get(month)) writes.set(partitionPath(root, month), contents);
    }
    await quotaTransaction(root).commit(writes);
  });
}

export function readQuotaSnapshots(root: string, range: QuotaSnapshotRange = {}): Promise<SnapshotEvent[]> {
  return readByMonth(root, range, month => readCanonicalMonth(root, month), row => row.fetchedAt);
}

/** Keep only the small, time-stamped projection used by the analytics worker.
 * The file identity check and the read both happen under the normal store lock. */
export function createQuotaProjection<T extends { ts: string }>(
  project: (snapshots: readonly SnapshotEvent[]) => T[],
): (root: string, range: QuotaSnapshotRange) => Promise<T[]> {
  const cache = new Map<string, { identity: string; rows: T[] }>();
  return (root, range) => readByMonth(root, range, async month => {
    const file = partitionPath(root, month);
    const stat = await fs.lstat(file, { bigint: true });
    if (!stat.isFile()) return [];
    const identity = [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(":");
    const previous = cache.get(file);
    if (previous?.identity === identity) return previous.rows;
    const rows = project(await readCanonicalMonth(root, month));
    cache.set(file, { identity, rows });
    // One year can straddle thirteen UTC months.
    if (cache.size > 13) cache.delete(cache.keys().next().value!);
    return rows;
  }, row => row.ts);
}

async function readCanonicalMonth(root: string, month: string): Promise<SnapshotEvent[]> {
  const { snapshots } = await readPartition(root, month);
  const unique = new Map<string, SnapshotEvent>();
  // Sanitization has already normalized timestamps to UTC.
  mergeInto(unique, snapshots.filter(item => item.fetchedAt.startsWith(month + "-")));
  return [...unique.values()].sort(compareSnapshots);
}

async function exclusive<T>(root: string, operation: () => Promise<T>): Promise<T> {
  const resolved = path.resolve(root);
  const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const previous = rootQueues.get(key) ?? Promise.resolve();
  const result = previous.catch(() => undefined).then(() => withPortableRootLock(resolved, operation));
  const tail = result.then(() => undefined, () => undefined);
  rootQueues.set(key, tail);
  return result.finally(() => {
    if (rootQueues.get(key) === tail) rootQueues.delete(key);
  });
}

async function readByMonth<T>(
  root: string, range: QuotaSnapshotRange, load: (month: string) => Promise<T[]>, timestamp: (row: T) => string,
): Promise<T[]> {
  const bounds = parseRange(range);
  const start = bounds.since === undefined ? undefined : new Date(bounds.since).toISOString();
  const end = bounds.until === undefined ? undefined : new Date(bounds.until).toISOString();
  return exclusive(root, async () => {
    await quotaTransaction(root).recover();
    let entries: Dirent[];
    try {
      entries = await fs.readdir(snapshotsDir(root), { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    const months = entries.filter(entry => entry.isFile())
      .map(entry => PARTITION_FILE.exec(entry.name)?.[1])
      .filter((month): month is string => !!month && validMonth(month)
        && (!start || month >= start.slice(0, 7)) && (!end || month <= end.slice(0, 7))).sort();
    const result: T[] = [];
    for (const month of months) {
      try {
        for (const row of await load(month)) {
          const ts = timestamp(row);
          if ((!start || ts >= start) && (!end || ts <= end)) result.push(row);
        }
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    return result;
  });
}

async function readPartition(root: string, month: string): Promise<{ contents?: string; snapshots: SnapshotEvent[] }> {
  const filePath = partitionPath(root, month);
  try {
    const info = await fs.lstat(filePath);
    if (!info.isFile()) return { snapshots: [] };
  } catch (error) {
    if (isMissing(error)) return { snapshots: [] };
    throw error;
  }
  const contents = await fs.readFile(filePath, "utf8");
  const snapshots: SnapshotEvent[] = [];
  for (const line of contents.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const item = sanitizeQuotaSnapshot(JSON.parse(line));
      if (item) snapshots.push(item);
    } catch {
      // Invalid lines are discarded when an affected partition is rewritten.
    }
  }
  return { contents, snapshots };
}

function quotaTransaction(root: string) {
  return new StoreTransaction(root, fs, {
    kind: "quota", validate: transaction => validateTransaction(root, transaction),
  });
}

export function sanitizeQuotaSnapshot(value: unknown): SnapshotEvent | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  if (item.kind !== "snapshot" || typeof item.provider !== "string" || !PROVIDERS.has(item.provider)
    || typeof item.status !== "string" || !STATUSES.has(item.status as UsageStatus)
    || !isIsoTimestamp(item.fetchedAt) || !Array.isArray(item.windows)) return undefined;
  const windows = item.windows.map(sanitizeWindow);
  if (windows.some((window) => window === undefined)) return undefined;
  const windowNames = new Set(windows.map((window) => window!.name));
  if (windowNames.size !== windows.length) return undefined;
  const result: SnapshotEvent = {
    kind: "snapshot",
    provider: item.provider,
    status: item.status as UsageStatus,
    windows: windows as UsageWindow[],
    fetchedAt: new Date(item.fetchedAt).toISOString(),
  };
  if (item.planType !== undefined) {
    if (!isNonEmptyString(item.planType)) return undefined;
    result.planType = item.planType;
  }
  if (item.cost !== undefined) {
    const cost = sanitizeCost(item.cost);
    if (!cost) return undefined;
    result.cost = cost;
  }
  return result;
}

/** Strict archive boundary: snapshots must contain exactly their canonical fields. */
export function validateQuotaSnapshotForArchive(value: unknown): SnapshotEvent {
  const sanitized = sanitizeQuotaSnapshot(value);
  if (!sanitized || canonicalJson(value) !== canonicalJson(sanitized)) {
    throw new Error("Invalid portable quota snapshot");
  }
  return sanitized;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sanitizeWindow(value: unknown): UsageWindow | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  if (typeof item.name !== "string" || !WINDOW_NAMES.has(item.name as UsageWindow["name"])) return undefined;
  const result: UsageWindow = { name: item.name as UsageWindow["name"] };
  for (const field of ["usedPercent", "remainingPercent"] as const) {
    if (item[field] !== undefined) {
      if (!isPercentage(item[field])) return undefined;
      result[field] = item[field];
    }
  }
  if (item.windowSeconds !== undefined) {
    if (!isSafeNonNegativeInteger(item.windowSeconds)) return undefined;
    result.windowSeconds = item.windowSeconds;
  }
  if (item.burnRatePctPerHour !== undefined) {
    if (item.burnRatePctPerHour !== null && !isBoundedNonNegative(item.burnRatePctPerHour)) return undefined;
    result.burnRatePctPerHour = item.burnRatePctPerHour;
  }
  if (item.safetyGapSeconds !== undefined) {
    if (item.safetyGapSeconds !== null && !isBoundedNonNegative(item.safetyGapSeconds)) return undefined;
    result.safetyGapSeconds = item.safetyGapSeconds;
  }
  if (item.resetsAt !== undefined) {
    if (!isIsoTimestamp(item.resetsAt)) return undefined;
    result.resetsAt = new Date(item.resetsAt).toISOString();
  }
  if (item.label !== undefined) {
    if (!isNonEmptyString(item.label)) return undefined;
    result.label = item.label;
  }
  if (item.pace !== undefined) {
    if (item.pace === null) result.pace = null;
    else {
      const pace = sanitizePace(item.pace);
      if (!pace) return undefined;
      result.pace = pace;
    }
  }
  return result;
}

function sanitizePace(value: unknown): UsagePace | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  if (typeof item.stage !== "string" || !PACE_STAGES.has(item.stage as UsagePace["stage"])
    || !isBoundedDelta(item.deltaPercent) || !isPercentage(item.expectedUsedPercent)
    || !isPercentage(item.actualUsedPercent)
    || (item.etaSeconds !== null && !isBoundedNonNegative(item.etaSeconds))
    || typeof item.willLastToReset !== "boolean") return undefined;
  return {
    stage: item.stage as UsagePace["stage"],
    deltaPercent: item.deltaPercent,
    expectedUsedPercent: item.expectedUsedPercent,
    actualUsedPercent: item.actualUsedPercent,
    etaSeconds: item.etaSeconds as number | null,
    willLastToReset: item.willLastToReset,
  };
}

function sanitizeCost(value: unknown): CostFactorResult | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  if (!isBoundedNonNegative(item.apiCostUSD) || !isBoundedNonNegative(item.subscriptionCostUSD)
    || (item.factor !== null && !isBoundedNonNegative(item.factor))
    || typeof item.isEstimate !== "boolean" || !isNonEmptyString(item.label)) return undefined;
  const result: CostFactorResult = {
    apiCostUSD: item.apiCostUSD,
    subscriptionCostUSD: item.subscriptionCostUSD,
    factor: item.factor as number | null,
    isEstimate: item.isEstimate,
    label: item.label,
  };
  if (item.windowLabel !== undefined) {
    if (!isNonEmptyString(item.windowLabel)) return undefined;
    result.windowLabel = item.windowLabel;
  }
  if (item.windowDays !== undefined) {
    if (!isSafeNonNegativeInteger(item.windowDays)) return undefined;
    result.windowDays = item.windowDays;
  }
  if (item.calculationMode !== undefined) {
    if (item.calculationMode !== "fixed" && item.calculationMode !== "actual-span") return undefined;
    result.calculationMode = item.calculationMode;
  }
  return result;
}

function requireQuotaSnapshot(value: unknown): SnapshotEvent {
  const sanitized = sanitizeQuotaSnapshot(value);
  if (!sanitized) throw new Error("Invalid portable quota snapshot");
  return sanitized;
}

function parseRange(range: QuotaSnapshotRange): { since?: number; until?: number } {
  const since = range.since === undefined ? undefined : parseBoundary(range.since, false);
  const until = range.until === undefined ? undefined : parseBoundary(range.until, true);
  if (since === null || until === null) throw new Error("Invalid portable quota range");
  if (since !== undefined && until !== undefined && since > until) {
    throw new Error("Invalid portable quota range: since is after until");
  }
  return { since, until };
}

function parseBoundary(value: string, endOfDay: boolean): number | null {
  const timestamp = DATE_ONLY.test(value)
    ? `${value}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`
    : value;
  return isIsoTimestamp(timestamp) ? Date.parse(timestamp) : null;
}

function validateTransaction(root: string, transaction: PendingTransaction): void {
  if (transaction.remove.length) throw new Error("Unexpected quota removals");
  const resolvedRoot = path.resolve(root);
  const seen = new Set<string>();
  for (const entry of transaction.entries) {
    const target = path.resolve(resolvedRoot, entry.target);
    const temporary = path.resolve(resolvedRoot, entry.temporary);
    const match = PARTITION_FILE.exec(path.basename(target));
    if (!match || !validMonth(match[1]) || path.dirname(target) !== snapshotsDir(resolvedRoot)
      || path.dirname(temporary) !== path.dirname(target)
      || !path.basename(temporary).startsWith(`${path.basename(target)}.`)
      || !path.basename(temporary).endsWith(".tmp")
      || entry.target !== path.relative(resolvedRoot, target)
      || entry.temporary !== path.relative(resolvedRoot, temporary)
      || seen.has(target)) throw new Error("invalid transaction path");
    seen.add(target);
  }
}

function identity(item: SnapshotEvent): string {
  return `${item.provider}\0${item.fetchedAt}`;
}

function mergeSnapshots(existing: SnapshotEvent, incoming: SnapshotEvent): SnapshotEvent {
  const windows = existing.windows.map((window) => ({ ...window }));
  const indexByName = new Map(windows.map((window, index) => [window.name, index]));
  for (const window of incoming.windows) {
    const index = indexByName.get(window.name);
    if (index === undefined) {
      indexByName.set(window.name, windows.length);
      windows.push({ ...window });
    } else {
      windows[index] = { ...windows[index], ...window };
    }
  }
  return {
    kind: "snapshot",
    provider: incoming.provider,
    status: incoming.status,
    ...(incoming.planType !== undefined
      ? { planType: incoming.planType }
      : existing.planType !== undefined ? { planType: existing.planType } : {}),
    windows,
    ...(incoming.cost !== undefined
      ? { cost: { ...incoming.cost } }
      : existing.cost !== undefined ? { cost: { ...existing.cost } } : {}),
    fetchedAt: incoming.fetchedAt,
  };
}

function mergeInto(target: Map<string, SnapshotEvent>, snapshots: readonly SnapshotEvent[]): void {
  for (const item of snapshots) {
    const key = identity(item);
    target.set(key, target.has(key) ? mergeSnapshots(target.get(key)!, item) : item);
  }
}

function groupByMonth(snapshots: readonly SnapshotEvent[]): Map<string, SnapshotEvent[]> {
  const grouped = new Map<string, SnapshotEvent[]>();
  for (const item of snapshots) {
    const month = monthKey(item.fetchedAt);
    const current = grouped.get(month) ?? [];
    current.push(item);
    grouped.set(month, current);
  }
  return grouped;
}

function serializeSnapshots(snapshots: readonly SnapshotEvent[]): string {
  if (snapshots.length === 0) return "";
  return `${[...snapshots].sort(compareSnapshots).map((item) => JSON.stringify(item)).join("\n")}\n`;
}

function compareSnapshots(left: SnapshotEvent, right: SnapshotEvent): number {
  // Both readers and writers sanitize fetchedAt to fixed-width UTC.
  if (left.fetchedAt === right.fetchedAt) return left.provider.localeCompare(right.provider);
  return left.fetchedAt < right.fetchedAt ? -1 : 1;
}

function snapshotsDir(root: string): string {
  return path.join(path.resolve(root), "snapshots");
}

function partitionPath(root: string, month: string): string {
  return path.join(snapshotsDir(root), `${month}.jsonl`);
}

function validMonth(month: string): boolean {
  const number = Number(month.slice(5));
  return number >= 1 && number <= 12;
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = ISO_TIMESTAMP.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const [, year, month, day, hour, minute, second, , offsetHour, offsetMinute] = match;
  const yearNumber = Number(year);
  const monthNumber = Number(month);
  const dayNumber = Number(day);
  return monthNumber >= 1 && monthNumber <= 12
    && dayNumber >= 1 && dayNumber <= daysInMonth(yearNumber, monthNumber)
    && Number(hour) <= 23 && Number(minute) <= 59 && Number(second) <= 59
    && (offsetHour === undefined || Number(offsetHour) <= 23)
    && (offsetMinute === undefined || Number(offsetMinute) <= 59);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function monthKey(timestamp: string): string {
  return new Date(timestamp).toISOString().slice(0, 7);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isPercentage(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0 && value <= 100;
}

function isBoundedDelta(value: unknown): value is number {
  return isFiniteNumber(value) && value >= -100 && value <= 100;
}

function isBoundedNonNegative(value: unknown): value is number {
  return isNonNegativeFinite(value) && value <= Number.MAX_SAFE_INTEGER;
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

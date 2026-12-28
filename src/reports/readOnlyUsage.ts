import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { isNeutralInternalMarker } from "../portable/eventAdapters";
import { readOnlyPartitions } from "../portable/readOnlyPartitions";
import type { PortableUsageEvent } from "../portable/types";
import { compareCanonicalEvents, monthKeyOf, sanitizePortableEvent } from "../portable/usageEventCodec";
import { deduplicateGlobally } from "../portable/usageStoreFormat";
import { projectKey } from "../shared/projectIdentity";
import { entryInDateRange, portableReadRange } from "./reportService";
import type { ReportProvider } from "./types";

export interface InsightFilter {
  provider: ReportProvider;
  timezone: string;
  since?: string;
  until?: string;
  /** Resolved by the main process. Null is an unknown or expired display name. */
  projectName?: string | null;
}

async function partitions(root: string) {
  const stat = async (target: string) => fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  const dir = await stat(root);
  if (!dir) return [];
  if (!dir.isDirectory() || !(await fs.lstat(path.dirname(root))).isDirectory()) throw new Error("Invalid history folder");
  if (!(await stat(path.join(root, "events")))) {
    if (await stat(path.join(root, "pending-store-transaction.json"))) throw new Error("Pending transaction");
    return [];
  }
  return readOnlyPartitions(root);
}

/** No store instance, index, state file, repair, cache writes or transaction replay. */
export async function visitUsage(root: string, since: string | undefined, until: string | undefined,
  visit: (event: PortableUsageEvent, timestamp: number) => void | Promise<void>, flush?: () => Promise<void> | void) {
  const files = await partitions(root);
  const range = portableReadRange(since, until);
  const first = range.since ? Date.parse(range.since) : -Infinity;
  const last = range.until ? Date.parse(range.until) : Infinity;
  for (const { file, month } of files) {
    if ((range.since && month < range.since.slice(0, 7)) || (range.until && month > range.until.slice(0, 7))) continue;
    const input = createReadStream(file, { encoding: "utf8" });
    try {
      const lines = createInterface({ input, crlfDelay: Infinity });
      for await (const line of lines) {
        if (!line.trim()) continue;
        let event: PortableUsageEvent | undefined;
        try { event = sanitizePortableEvent(JSON.parse(line)).event; } catch { /* Fail closed below. */ }
        if (!event || monthKeyOf(event.occurredAt) !== month) throw new Error("Invalid history record");
        const at = Date.parse(event.occurredAt);
        if (at >= first && at <= last) {
          const pending = visit(event, at);
          if (pending) await pending;
        }
      }
    } finally { input.destroy(); }
  }
  await flush?.();
  if (JSON.stringify(files) !== JSON.stringify(await partitions(root))) throw new Error("History changed during the read");
}

export async function readUsageWithoutRecovery(root: string, since?: string, until?: string) {
  const events: PortableUsageEvent[] = [];
  await visitUsage(root, since, until, event => { events.push(event); });
  return deduplicateGlobally(events);
}

interface UsageSummary<T> {
  add(event: PortableUsageEvent): void | Promise<void>;
  result(): T;
}

// Keep one batch for late arrivals across a batch boundary. This bounds the number
// of full events retained while allowing append-only files to contain clock skew.
const BATCH_SIZE = 4096;

/** Apply the canonical order and ID tie breaker before aggregating. If a record
 * predates an already summarized batch, discard the provisional result and use
 * the store's complete global sort, without changing any source files. */
export async function summarizeUsage<T>(root: string, range: { since?: string; until?: string },
  create: () => UsageSummary<T>): Promise<T> {
  const seen = new Set<string>();
  const buffer: PortableUsageEvent[] = [];
  let previous: PortableUsageEvent | undefined;
  let unordered = false;
  const summary = create();

  async function drain(retain: number) {
    buffer.sort(compareCanonicalEvents);
    if (previous && compareCanonicalEvents(previous, buffer[0]) > 0) {
      unordered = true;
      return;
    }
    for (const event of buffer.splice(0, buffer.length - retain)) {
      previous = event;
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      const pending = summary.add(event);
      if (pending) await pending;
    }
  }

  await visitUsage(root, range.since, range.until, event => {
    if (unordered) return;
    buffer.push(event);
    if (buffer.length === 2 * BATCH_SIZE) return drain(BATCH_SIZE);
  }, () => {
    if (!unordered && buffer.length) return drain(0);
  });
  if (!unordered) return summary.result();
  seen.clear();
  buffer.length = 0;
  const fallback = create();
  for (const event of await readUsageWithoutRecovery(root, range.since, range.until)) {
    const pending = fallback.add(event);
    if (pending) await pending;
  }
  return fallback.result();
}

export function matchesScope(event: PortableUsageEvent, filter: InsightFilter): boolean {
  return (filter.provider === "all" || filter.provider === event.provider)
    && !isNeutralInternalMarker(event)
    && (filter.projectName === undefined || filter.projectName === projectKey(event.projectName, event.projectId));
}

export function inPeriod(timestamp: string, filter: InsightFilter): boolean {
  return entryInDateRange(timestamp, filter.timezone, filter.since, filter.until);
}

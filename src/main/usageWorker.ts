import { MessageChannel, parentPort, workerData, type MessagePort } from "node:worker_threads";
import path from "node:path";
import { enrichPortableEventCosts, type PortablePricingResolver } from "../portable/costEnrichment";
import { ingestPortableUsage } from "../portable/ingestion";
import { readUsageWindow, type WindowRequest } from "../portable/usageWindow";
import { markMigrationComplete, migrateLegacyData, type MigrationRefreshOwner } from "../portable/migration";
import { getSharedUsageStore } from "../portable/usageStore";
import { appendQuotaSnapshots } from "../portable/quotaStore";
import type { SnapshotEvent } from "./debugEvents";
import type { AnalyticsSummaryTaskInput } from "./analyticsWorker";
import { buildPortableSummary } from "./portableSummary";
import type { CodexTier } from "../pricing/codex-log-reader";
import type { VersionedModelPricing } from "../pricing/historical-pricing-resolver";
import type { BackfillDayRecord } from "../reports/types";
import { runPortableReports, type PortableReportQuery } from "../reports/portableReports";
import { errnoCode } from "../shared/errors";

export interface UsageSources {
  claudeProjectsDirs: string[];
  codexSessionsDirs: string[];
  codexSpeed: CodexTier;
}

export type UsageTask =
  | AnalyticsSummaryTaskInput
  | { task: "ingest"; sources: UsageSources }
  | { task: "usage-window"; request: WindowRequest }
  | { task: "reconcile"; records: readonly BackfillDayRecord[]; owner?: MigrationRefreshOwner }
  | { task: "complete"; revision: string; owner?: MigrationRefreshOwner }
  | { task: "revision" }
  | { task: "reports"; query: PortableReportQuery }
  | { task: "quota"; snapshots: readonly SnapshotEvent[] }
  | { task: "recent"; since: string };

export interface PriceRequest {
  task: "prices";
  model: string;
  timestamps: readonly string[];
  reply: MessagePort;
}

// Keep proxy settings and the single writer for pricing history in the main
// process. Bound the work on its event loop even during a full price repair.
const pricing: PortablePricingResolver = {
  async getModelPricingBatch(model, timestamps) {
    const prices: (VersionedModelPricing | null)[] = [];
    for (let i = 0; i < timestamps.length; i += 2048) {
      const { port1, port2 } = new MessageChannel();
      const batch = timestamps.slice(i, i + 2048);
      try {
        const result = await new Promise<(VersionedModelPricing | null)[]>((resolve, reject) => {
          port1.once("message", resolve);
          port1.once("close", () => reject(new Error("Price lookup failed")));
          parentPort!.postMessage({ task: "prices", model, timestamps: batch, reply: port2 } satisfies PriceRequest, [port2]);
        });
        if (result.length !== batch.length) throw new Error("Incomplete price batch");
        prices.push(...result);
      } finally { port1.close(); }
    }
    return prices;
  },
};

const statePath: string = workerData.statePath;
const store = getSharedUsageStore(path.dirname(statePath));

async function run(input: UsageTask) {
  switch (input.task) {
    case "ingest": {
      const { codexSpeed, ...roots } = input.sources;
      const { inserted, updated } = await ingestPortableUsage({
        store, ...roots, protectExistingHistory: true,
        enrichCosts: events => enrichPortableEventCosts(events, pricing, codexSpeed),
      });
      return { inserted, updated };
    }
    case "reconcile":
      return migrateLegacyData({
        store, statePath, records: input.records, expectedOwner: input.owner, finalizeState: false,
      });
    case "complete":
      return markMigrationComplete(statePath, input.revision, store, input.owner);
    case "revision":
      return store.getRevision();
    case "usage-window":
      return readUsageWindow(store, input.request);
    case "recent":
      return store.read({ since: input.since });
    case "reports":
      return runPortableReports(input.query, store);
    case "summary":
      return buildPortableSummary(input, store);
    case "quota":
      return appendQuotaSnapshots(workerData.quotaDir, input.snapshots);
  }
}

parentPort!.on("message", (input: UsageTask & { id: number }) => {
  void run(input).then(
    result => parentPort!.postMessage({ id: input.id, ok: true, result }),
    error => parentPort!.postMessage({ id: input.id, ok: false, error: "Usage worker operation failed", code: errnoCode(error) }),
  );
});

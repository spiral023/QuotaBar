import path from "node:path";
import { Worker } from "node:worker_threads";
import type { PortablePricingResolver } from "../portable/costEnrichment";
import type { DeferredMigrateLegacyDataResult, MigrationRefreshOwner, MigrationStateTransitionResult } from "../portable/migration";
import { releaseLocksOfExitedThread } from "../portable/rootLock";
import type { PortableUsageEvent } from "../portable/types";
import type { BackfillDayRecord, ReportResult } from "../reports/types";
import type { PortableReportQuery } from "../reports/portableReports";
import { log } from "./logging";
import type { SnapshotEvent } from "./debugEvents";
import type { AnalyticsSummary } from "./analyticsSummary";
import type { AnalyticsSummaryTaskInput } from "./analyticsWorker";
import type { PriceRequest, UsageSources, UsageTask } from "./usageWorker";
import { PersistentWorkerClient } from "./workerClient";
import type { UsageWindow, WindowRequest } from "../portable/usageWindow";

/** One store and one set of partition caches for imports, reconciliation and readiness checks. */
export class UsageWorkerClient {
  private readonly client: PersistentWorkerClient;

  constructor(statePath: string, pricing: PortablePricingResolver, quotaDir: string) {
    this.client = new PersistentWorkerClient(() => {
      const worker = new Worker(path.join(__dirname, "usageWorker.js"), { workerData: { statePath, quotaDir } });
      // Node resets threadId to -1 on exit. Only reclaim locks after the thread is gone.
      const { threadId } = worker;
      worker.once("exit", () => {
        void releaseLocksOfExitedThread([path.dirname(statePath), quotaDir], threadId)
          .catch(() => log.warn("Could not release usage worker locks"));
      });
      worker.on("message", (request: PriceRequest | { id: number }) => {
        if (!("task" in request) || request.task !== "prices") return;
        const { model, timestamps, reply } = request;
        void pricing.getModelPricingBatch(model, timestamps)
          .then(prices => reply.postMessage(prices))
          .catch(() => { /* Closing the port signals failure without forwarding diagnostics. */ })
          .finally(() => reply.close());
      });
      return worker;
    }, { timeoutMs: null, maxPending: 32 });
  }

  private request<T>(task: UsageTask): Promise<T> {
    return this.client.request(task) as Promise<T>;
  }

  ingest(sources: UsageSources): Promise<{ inserted: number; updated: number }> {
    return this.request({ task: "ingest", sources });
  }

  usageWindow(request: WindowRequest): Promise<UsageWindow> {
    return this.request({ task: "usage-window", request });
  }

  reconcileLegacy(records: readonly BackfillDayRecord[], owner?: MigrationRefreshOwner): Promise<DeferredMigrateLegacyDataResult> {
    return this.request({ task: "reconcile", records, owner });
  }

  completeMigration(revision: string, owner?: MigrationRefreshOwner): Promise<MigrationStateTransitionResult> {
    return this.request({ task: "complete", revision, owner });
  }

  getRevision(): Promise<string> {
    return this.request({ task: "revision" });
  }

  readRecent({ since }: { since: string }): Promise<PortableUsageEvent[]> {
    return this.request({ task: "recent", since });
  }

  runReports(query: PortableReportQuery): Promise<ReportResult[]> {
    return this.request({ task: "reports", query });
  }

  summary(input: AnalyticsSummaryTaskInput): Promise<AnalyticsSummary> {
    return this.request(input);
  }

  appendQuota(snapshots: readonly SnapshotEvent[]): Promise<void> {
    return this.request({ task: "quota", snapshots });
  }

  close(): Promise<void> {
    return this.client.close();
  }
}

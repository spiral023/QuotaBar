import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { getCodexSessionsDirs } from "../config/paths";
import { readPriceDetails, type PriceScenario } from "../reports/priceDetails";
import type { InsightFilter } from "../reports/readOnlyUsage";
import { readTurnDetails, type TurnProgress } from "../reports/turnDetails";

export type InsightQuery = Omit<InsightFilter, "projectName"> & { projectLabel?: string } &
  ({ kind: "prices"; scenario: PriceScenario } | { kind: "turns" });

type Work = { filter: InsightFilter } & (
  { kind: "prices"; scenario: PriceScenario } | { kind: "turns"; codexHomes: string[] }
);

async function calculate(input: Work) {
  if (input.kind === "prices") return readPriceDetails(input.filter, input.scenario);
  return readTurnDetails(input.filter, getCodexSessionsDirs({ codexHomes: input.codexHomes }), undefined,
    progress => parentPort!.postMessage({ progress }));
}

export type InsightResult = Awaited<ReturnType<typeof calculate>> | { status: "failed" | "cancelled" };

if (!isMainThread && workerData?.task === "historyInsights") {
  void calculate(workerData.input).then(
    result => parentPort!.postMessage(result),
    () => parentPort!.postMessage({ status: "failed" }),
  );
}

/** Separate from the continuously running analytics worker. Only explicit requests read rollouts.
 * Cancelling releases the parser and its private join keys without interrupting dashboard queries. */
export class HistoryInsights {
  private stop?: () => void;

  cancel() { this.stop?.(); }

  run(input: Work, onProgress?: (data: TurnProgress) => void): Promise<InsightResult> {
    this.cancel();
    return new Promise(resolve => {
      let worker: Worker;
      try {
        worker = new Worker(__filename, { workerData: { task: "historyInsights", input } });
      } catch {
        resolve({ status: "failed" });
        return;
      }
      const finish = (result: InsightResult) => {
        if (this.stop !== cancel) return;
        this.stop = undefined;
        clearTimeout(timeout);
        void worker.terminate().catch(() => undefined);
        resolve(result);
      };
      const cancel = () => finish({ status: "cancelled" });
      const timeout = setTimeout(() => finish({ status: "failed" }), 10 * 60_000);
      timeout.unref();
      this.stop = cancel;
      worker.once("error", () => finish({ status: "failed" }));
      worker.once("exit", () => finish({ status: "failed" }));
      worker.on("message", (value: InsightResult | { progress: TurnProgress }) => {
        if (this.stop !== cancel) return;
        if ("progress" in value) {
          timeout.refresh();
          try { onProgress?.(value.progress); }
          catch { cancel(); }
        } else finish(value);
      });
      worker.unref();
    });
  }
}

import { Worker } from "node:worker_threads";
import path from "node:path";
import type { AgentRoots } from "./agentRootDiscovery";
import type { ReviewProgress, UsageReview } from "../portable/usageReview";

export type ReviewResult = { ok: true; report: UsageReview } | { ok: false; error: "busy" | "cancelled" | "unavailable" };

export class UsageReviewClient {
  private active?: Worker;
  private stopping = false;

  async start(roots: AgentRoots, progress: (state: ReviewProgress) => void): Promise<ReviewResult> {
    if (this.active) return { ok: false, error: "busy" };
    const unavailable = { ok: false, error: "unavailable" } as const;
    try {
      const worker = new Worker(path.join(__dirname, "usageReviewWorker.js"), { workerData: roots });
      this.active = worker;
      this.stopping = false;
      worker.unref();
      return await new Promise<ReviewResult>(resolve => {
        worker.on("message", (value: ReviewResult | { progress: ReviewProgress }) => {
          if (this.stopping) return;
          if ("progress" in value) progress(value.progress);
          else resolve(value);
        });
        worker.once("error", () => resolve(unavailable));
        worker.once("exit", () => resolve(this.stopping ? { ok: false, error: "cancelled" } : unavailable));
      });
    } catch { return unavailable; }
    finally { this.active = undefined; }
  }

  async cancel(): Promise<void> {
    if (!this.active || this.stopping) return;
    this.stopping = true;
    await this.active.terminate();
  }
}

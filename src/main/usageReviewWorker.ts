import { parentPort, workerData } from "node:worker_threads";
import {
  getClaudeProjectsDirs, getCodexSessionsDirs, getPortableUsageDir, getHistoricalPricingPath,
} from "../config/paths";
import { reviewUsage } from "../portable/usageReview";
import type { AgentRoots } from "./agentRootDiscovery";

// This short-lived worker never opens the writing store or the live price resolver.
async function run(roots: AgentRoots) {
  const additional = { ...roots, env: {} };
  return reviewUsage({
    usageDir: getPortableUsageDir(),
    priceHistory: getHistoricalPricingPath(),
    claudeProjectsDirs: [...getClaudeProjectsDirs(), ...getClaudeProjectsDirs(additional)],
    codexSessionsDirs: [...getCodexSessionsDirs(), ...getCodexSessionsDirs(additional)],
  }, progress => parentPort!.postMessage({ progress }));
}

void run(workerData).then(
  report => parentPort!.postMessage({ ok: true, report }),
  () => parentPort!.postMessage({ ok: false, error: "unavailable" }),
);

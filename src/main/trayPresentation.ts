import type { UsageSnapshot } from "../providers/types";
import { effectiveWindow } from "../usage/effectiveWindow";
import { sortByProviderOrder } from "../providers/providerOrder";

export function buildTooltip(snapshots: UsageSnapshot[], providerOrder?: unknown): string {
  const lines = ["QuotaBar"];
  const ordered = sortByProviderOrder(snapshots, providerOrder, (snapshot) => snapshot.provider);
  for (const snapshot of ordered) {
    if (snapshot.status !== "ok" && snapshot.status !== "stale") continue;
    const win = effectiveWindow(snapshot.windows);
    const usage = win?.usedPercent;
    if (typeof usage === "number") {
      const period = win?.name === "weekly" ? " weekly" : "";
      const stale = snapshot.status === "stale" ? " (stale)" : "";
      lines.push(`${capitalize(snapshot.provider)}: ${Math.round(usage)}%${period}${stale}`);
    }
  }
  return lines.join("\n");
}

function capitalize(value: string): string {
  return value.slice(0, 1).toUpperCase() + value.slice(1);
}

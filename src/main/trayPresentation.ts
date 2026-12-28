import type { UsageSnapshot } from "../providers/types";
import { effectiveWindow } from "../usage/effectiveWindow";
import { sortByProviderOrder } from "../providers/providerOrder";
import { scopedNotice } from "../providers/liveLimits";
import type { TrayAccount } from "./liveAccounts";

export function buildTooltip(snapshots: UsageSnapshot[], providerOrder?: unknown, pin?: TrayAccount | null): string {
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
  for (const snapshot of ordered) {
    if (snapshot.status !== "ok") continue;
    const notice = scopedNotice(snapshot, !!effectiveWindow(snapshot.windows));
    if (notice && lines.join("\n").length + notice.text.length < 127) lines.push(notice.text);
  }
  if (pin) {
    const left = 126 - lines.join("\n").length;
    const value = "Pinned · " + pin.label + " · " + (pin.status || pin.metrics[0] || pin.source);
    if (left > 12) lines.push(value.length <= left ? value : value.slice(0, left - 1) + "…");
  }
  return lines.join("\n");
}

function capitalize(value: string): string {
  return value.slice(0, 1).toUpperCase() + value.slice(1);
}

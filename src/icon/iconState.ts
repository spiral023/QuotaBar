import type { UsageSnapshot } from "../providers/types";
import { effectiveWindow } from "../usage/effectiveWindow";
import { sortByProviderOrder } from "../providers/providerOrder";
import type { BarData, TrayIconState } from "./renderTrayIcon";

export function buildIconState(snapshots: UsageSnapshot[], providerOrder?: unknown): TrayIconState {
  function barFor(snap: UsageSnapshot): BarData | undefined {
    if (!snap || (snap.status !== "ok" && snap.status !== "stale")) return undefined;
    const win = effectiveWindow(snap.windows);
    return {
      provider: snap.provider,
      usedPercent: win?.usedPercent,
      isStale: snap.status === "stale",
    };
  }

  return {
    bars: sortByProviderOrder(snapshots, providerOrder, (snapshot) => snapshot.provider)
      .map(barFor)
      .filter((bar): bar is BarData => bar !== undefined),
    hasError: snapshots.some((s) => s.status === "stale" || s.status === "error"),
  };
}

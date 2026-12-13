import type { UsageWindow } from "../providers/types";

/** Match the live card, including the five-hour tie break. */
export function effectiveWindow(windows: readonly UsageWindow[]): UsageWindow | undefined {
  const five = windows.find(w => w.name === "fiveHour" && Number.isFinite(w.usedPercent));
  const week = windows.find(w => w.name === "weekly" && Number.isFinite(w.usedPercent));
  if (!five) return week;
  return week && week.usedPercent! > five.usedPercent! ? week : five;
}

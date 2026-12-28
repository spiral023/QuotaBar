import { describe, expect, it } from "vitest";
import { buildTooltip } from "../src/main/trayPresentation";
import type { UsageSnapshot } from "../src/providers/types";

function snap(provider: string, usedPercent: number): UsageSnapshot {
  return {
    provider,
    status: "ok",
    windows: [{ name: "fiveHour", usedPercent }],
    updatedAt: "2026-07-10T12:00:00.000Z",
  };
}

describe("tray presentation order", () => {
  it("preserves both primary percentages in a bounded tooltip and avoids presenting stale pinned values as fresh", () => {
    const readings = [snap("claude", 30), snap("codex", 33)];
    const pin = { label: "Codex · Studio", source: "Additional CLI" as const, status: "Rate limited" as const, metrics: ["Week 95.0% used"] };
    const tooltip = buildTooltip(readings, undefined, pin);
    expect(tooltip).toContain("Pinned · Codex · Studio · Rate limited");
    expect(tooltip).not.toContain("95.0%");
    const full = buildTooltip(readings, undefined, { ...pin, status: "", label: "A".repeat(32), metrics: ["Long".repeat(50)] });
    expect(full).toContain("Claude: 30%");
    expect(full).toContain("Codex: 33%");
    expect(full.endsWith("…")).toBe(true);
    expect(full.length).toBeLessThanOrEqual(127);
  });
  it("reflects an exhausted week and a stale value even when a five-hour window comes first", () => {
    const snapshot = snap("codex", 12);
    snapshot.windows.push({ name: "weekly", usedPercent: 100 });
    expect(buildTooltip([snapshot])).toContain("Codex: 100% weekly");
    snapshot.status = "stale";
    expect(buildTooltip([snapshot])).toContain("100% weekly (stale)");
    snapshot.status = "not_authenticated";
    expect(buildTooltip([snapshot])).toBe("QuotaBar");
  });

  it("lists tooltip providers in the configured order", () => {
    const snapshots = [snap("claude", 50), snap("codex", 75)];

    expect(buildTooltip(snapshots, ["codex", "claude"]).split("\n")).toEqual([
      "QuotaBar",
      "Codex: 75%",
      "Claude: 50%",
    ]);
  });
});

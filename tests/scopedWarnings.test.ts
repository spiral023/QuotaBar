import { describe, expect, it } from "vitest";
import { defaultNotificationSettings as settings } from "../src/config/settings";
import { NotificationEngine, NotificationStateStore } from "../src/main/notificationEngine";
import { buildTooltip } from "../src/main/trayPresentation";
import type { UsageSnapshot } from "../src/providers/types";

function snapshot(usedPercent: number, status: UsageSnapshot["status"] = "ok"): UsageSnapshot {
  return {
    provider: "codex", status, updatedAt: new Date().toISOString(),
    windows: [{ name: "fiveHour", usedPercent: 30 }, { name: "weekly", usedPercent: 33 }],
    scopedLimits: [{ id: "spark-18000", label: "Spark", usedPercent, windowSeconds: 18000 }],
  };
}

describe("limits on a specific model", () => {
  const engine = new NotificationEngine();
  function evaluate(state: NotificationStateStore, s: UsageSnapshot, config = settings, prev?: UsageSnapshot) {
    return engine.evaluate({ current: [s], previous: prev ? [prev] : [], settings: config, now: new Date(2026, 6, 1, 13) }, state);
  }
  it("uses the normal high and critical rules, independently of the general quota", () => {
    const state = new NotificationStateStore();
    expect(evaluate(state, snapshot(79))).toEqual([]);
    expect(evaluate(state, snapshot(80))).toMatchObject([{ ruleId: "highUsage", windowName: "Spark 5h", openTab: "live" }]);
    expect(evaluate(state, snapshot(90))).toEqual([]);
    const critical = evaluate(state, snapshot(99));
    expect(critical).toMatchObject([{ ruleId: "criticalUsage", severity: "critical" }]);
    expect(critical[0].title).toContain("Spark 5h");
    expect(state.getLastPercent("codex", "weekly")).toBe(33);
    const reopened = new NotificationStateStore();
    reopened.loadPersisted(state.serialize());
    expect(evaluate(reopened, snapshot(99))).toEqual([]);
  });

  it("never fires for stale data, disabled rules or a different login's first sample", () => {
    const state = new NotificationStateStore();
    expect(evaluate(state, snapshot(100, "stale"))).toEqual([]);
    expect(evaluate(state, snapshot(100), { ...settings, enabled: false })).toEqual([]);
    const login = (accountId: string): UsageSnapshot => ({ ...snapshot(100), identity: { accountId } });
    expect(evaluate(new NotificationStateStore(), login("b"), settings, login("a"))).toEqual([]);
  });

  it("honors customized thresholds, quiet hours, simultaneous general and scoped crossings", () => {
    const state = new NotificationStateStore();
    const custom = { ...settings, rules: { ...settings.rules, highUsage: { ...settings.rules.highUsage, thresholdPercent: 90 } } };
    expect(evaluate(state, snapshot(89), custom)).toEqual([]);
    expect(evaluate(state, snapshot(91), { ...custom, quietHours: { enabled: true, start: "00:00", end: "23:59" } })).toEqual([]);
    const both = snapshot(99);
    both.windows[1].usedPercent = 99;
    expect(evaluate(state, both).map(e => e.windowName).sort()).toEqual(["Spark 5h", "weekly"]);
  });

  it("reserves tooltip space for the actual general usage and labels the exception", () => {
    expect(buildTooltip([snapshot(99)])).toBe("QuotaBar\nCodex: 33% weekly\nSpark 99% used");
    expect(buildTooltip([snapshot(79)])).not.toContain("Spark");
    expect(buildTooltip([snapshot(99, "stale")])).not.toContain("Spark");
    const only = { ...snapshot(14), windows: [] };
    expect(buildTooltip([only])).toContain("Spark 14% used");
    expect(buildTooltip([only])).not.toContain("Codex: 14%");
  });
});

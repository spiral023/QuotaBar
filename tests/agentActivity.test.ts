import { describe, expect, it, vi } from "vitest";
import { normalizeNotificationSettings } from "../src/config/settings";
import { AgentMonitor } from "../src/usage/agentActivity";
import { ProjectCatalog } from "../src/reports/projectCatalog";
import { runPortableReports } from "../src/reports/portableReports";
import { PortableUsageStore } from "../src/portable/usageStore";
import { NotificationEngine, NotificationStateStore } from "../src/main/notificationEngine";
import type { PortableUsageEvent } from "../src/portable/types";
import { validIpcArguments } from "../src/shared/ipcContract";

const now = Date.now();
const minute = 60_000;
const settings = normalizeNotificationSettings(undefined);
settings.rules.burnRateSpike.enabled = true;
settings.rules.cacheHitDrop.enabled = true;
const { rules } = settings;

function entry(minutesAgo: number, patch: Partial<PortableUsageEvent> = {}): PortableUsageEvent {
  return {
    id: String(minutesAgo), occurredAt: new Date(now - minutesAgo * minute).toISOString(),
    provider: "codex", source: "codex-log", synthetic: false, schemaVersion: 1,
    model: "fixture", projectName: "private-alpha", sessionKey: "private-session",
    inputTokens: 200, cacheReadTokens: 3800, outputTokens: 100, cacheCreationTokens: 0,
    reasoningOutputTokens: 80, costUSD: 0.1, ...patch,
  };
}

function spike() {
  const prior = [5, 8, 11, 14, 17].map(n => entry(n));
  const recent = [0, 1, 2].map(n => entry(n, { inputTokens: 9000, cacheReadTokens: 1000 }));
  return [...recent, ...prior];
}

async function snapshot(events = spike()) {
  const catalog = new ProjectCatalog();
  return new AgentMonitor(async () => events).snapshot(now, rules, name => catalog.label(name, true));
}

describe("recent agent usage", () => {
  it("uses a rolling window, preserving provider boundaries and excluding non-activity", async () => {
    const rows = await snapshot([
      entry(30), entry(-1), entry(2, { synthetic: true }), entry(1, { source: "legacy-reconciliation" }),
      entry(2, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }),
      entry(1, { model: "new" }), entry(5, { costUSD: undefined }),
      entry(3, { provider: "claude", source: "claude-log" }),
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      provider: "codex", project: "Project 1", tokens: 8200, tokensPerMinute: 820,
      first: now - 5 * minute, last: now - minute, costUSD: 0.1, partialPricing: true, model: "new",
    });
    expect(rows[1].session).not.toBe(rows[0].session);
    expect(JSON.stringify(rows)).not.toContain("private");
  });

  it("shares reads while aging sessions out and retries after a failed read", async () => {
    const read = vi.fn(async () => [entry(0)]).mockRejectedValueOnce(new Error("not ready"));
    const monitor = new AgentMonitor(read);
    const get = (at = now) => monitor.snapshot(at, rules, () => "project");
    await expect(get()).rejects.toThrow("not ready");
    const [a, b] = await Promise.all([get(), get()]);
    expect(a).toEqual(b);
    monitor.invalidate();
    expect(await get()).toEqual(a);
    expect(await get(now + 31 * minute)).toEqual([]);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("compares sustained five-minute activity with the previous fifteen minutes", async () => {
    const [row] = await snapshot();
    expect(row.burnFactor).toBeCloseTo(30300 * 3 / 20500);
    expect(row.cacheDrop).toEqual({ before: 95, after: 10 });
    const [claude] = await snapshot(spike().map(e => ({ ...e, provider: "claude", source: "claude-log" })));
    expect(claude.cacheDrop).toBeNull();
    const [single] = await snapshot([entry(0, { inputTokens: 200000 }), ...spike().slice(3)]);
    expect(single).toMatchObject({ burnFactor: null, cacheDrop: null });
    const [short] = await snapshot(spike().map((e, i) => i < 3 ? entry(i / 10, { inputTokens: 200000 }) : e));
    expect(short).toMatchObject({ burnFactor: null, cacheDrop: null });
    const [idle] = await snapshot(spike().slice(0, 3));
    expect(idle).toMatchObject({ burnFactor: null, cacheDrop: null });
  });

  it("honors opt-in, quiet hours, freshness, cooldown, privacy and the global gap", async () => {
    const agents = await snapshot();
    const engine = new NotificationEngine();
    const state = new NotificationStateStore();
    const evaluate = (config = settings, since = now - minute) =>
      engine.evaluateActivity(agents, config, state, since, new Date(now));
    expect(evaluate(normalizeNotificationSettings(undefined))).toEqual([]);
    expect(evaluate({ ...settings, enabled: false })).toEqual([]);
    const hour = new Date(now).getHours();
    expect(evaluate({ ...settings, quietHours: { enabled: true, start: `${hour}:00`, end: `${(hour + 1) % 24}:00` } })).toEqual([]);
    expect(evaluate(settings, now)).toEqual([]);
    const last = agents[0].last;
    agents[0].last = now - 3 * minute;
    expect(evaluate(settings, now - 4 * minute)).toEqual([]);
    agents[0].last = last;
    const warning = evaluate();
    expect(warning).toMatchObject([{ ruleId: "burnRateSpike", openTab: "live", severity: "warning" }]);
    expect(evaluate({ ...settings, minimumGapMinutes: 5 })).toEqual([]);
    expect(evaluate()).toMatchObject([{ ruleId: "cacheHitDrop" }]);
    expect(evaluate()).toEqual([]);
    expect(JSON.stringify([warning, state.serialize()])).not.toMatch(/Project 1|private|fixture/);
  });

  it("normalizes invalid alert thresholds and cooldowns", () => {
    const malformed = structuredClone(settings);
    malformed.rules.burnRateSpike.factor = 0;
    malformed.rules.cacheHitDrop.codexThresholdPercent = 110;
    malformed.rules.burnRateSpike.cooldownMinutes = -5;
    const normalized = normalizeNotificationSettings(malformed);
    expect(normalized.rules.burnRateSpike).toMatchObject({ factor: 2, cooldownMinutes: 180 });
    expect(normalized.rules.cacheHitDrop.codexThresholdPercent).toBe(90);
  });
});

describe("project filters", () => {
  it("uses consistent aliases for both providers, exact folder names and unknown projects", async () => {
    const projects = new ProjectCatalog();
    const events = [
      entry(1), entry(2, { provider: "claude", projectName: "/work/private-alpha" }),
      entry(3, { projectName: "private-alpha-2" }), entry(4, { projectName: undefined }),
    ];
    const label = projects.label("private-alpha", true);
    const store = new PortableUsageStore("unused");
    const read = vi.spyOn(store, "read").mockResolvedValue(events);
    const filtered = async (value: string, anonymous: boolean) => {
      const [report] = await runPortableReports({
        request: { type: "session", source: "live" }, projectName: projects.resolve(value, anonymous),
      }, store);
      expect(report.request.source).toBe("portable");
      return report.totals.inputTokens;
    };
    expect(await filtered("private-alpha", true)).toBe(0);
    expect(read).not.toHaveBeenCalled();
    expect(await filtered(label, true)).toBe(400);
    expect(await filtered("private-alpha", false)).toBe(400);
    expect(await filtered("Unknown project", true)).toBe(200);
    read.mockClear();
    const batch = await runPortableReports({ request: { type: "hourly" }, providers: ["codex", "claude"] }, store);
    expect(batch.map(report => report.totals.inputTokens)).toEqual([600, 200]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(validIpcArguments("reports:get", [{ projectLabel: ["x"] }])).toBe(false);
    expect(validIpcArguments("agents:get", [{}])).toBe(false);
  });
});

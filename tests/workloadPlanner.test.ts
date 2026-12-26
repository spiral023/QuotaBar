import fs from "node:fs";
import vm from "node:vm";
import { describe, it, expect } from "vitest";
import { defaultSettings, normalizeNotificationSettings, normalizeSettings } from "../src/config/settings";
import { sanitizeImportedSettings } from "../src/portable/archiveManifest";
import { NotificationEngine, NotificationStateStore } from "../src/main/notificationEngine";
import type { UsageSnapshot } from "../src/providers/types";
import { UsageStore } from "../src/usage/usageStore";
import { claudeResetInventory, codexResetInventory } from "../src/providers/resetInventory";

const now = +new Date(2026, 11, 25, 12); // Friday, local time
const hour = 3600_000;
const iso = (offset: number) => new Date(now + offset * hour).toISOString();
const reading = (provider: string, usedPercent = 30, offset = 0): UsageSnapshot => ({
  provider, status: "ok", updatedAt: iso(offset), identity: { accountId: "first" },
  windows: [{ name: "weekly", usedPercent, resetsAt: iso(60) }],
});

type Plan = {
  daily: { target: number; left: number; spent: number } | null;
  spare: boolean;
  count: number | null;
};
type Planner = {
  providerState(snapshot: UsageSnapshot, config: Partial<typeof defaultSettings>, now: number): Plan | null;
  recommendations(providers: Plan[], agents: unknown[], now: number): string[];
};
const context = { QB: { projectLabel: (name: string) => name } };
vm.runInNewContext(fs.readFileSync("src/renderer/tabs/planner.js", "utf8"), context);
const planner = (context.QB as unknown as { planner: Planner }).planner;

describe("personal quota plan", () => {
  it("uses local weekdays, weekend weights, reserve and unused quota after midnight", () => {
    const store = new UsageStore();
    store.update([reading("claude", 30, -2)]);
    const [current] = store.update([reading("claude", 37)]);
    const settings = { weekendWeightPercent: 50, budgetReservePercent: 10 };
    expect(planner.providerState(current, settings, now)?.daily).toMatchObject({ target: 30, spent: 7, left: 23 });
    const [saturday] = store.update([reading("claude", 40, 24)]);
    expect(planner.providerState(saturday, settings, now + 24 * hour)?.daily).toMatchObject({ target: 25, spent: 0 });
    expect(planner.providerState(saturday, { weekendWeightPercent: 0 }, now + 24 * hour)?.daily?.target).toBe(0);
    expect(planner.providerState(current, { budgetReservePercent: 90 }, now)?.spare).toBe(false);
  });

  it("retains a baseline on restart and discards it on a quota drop, reset, account or plan change", () => {
    const first = new UsageStore().update([{ ...reading("codex", 20, -1), planType: "base" }]);
    const fresh = { ...reading("codex", 25), planType: "base" };
    expect(new UsageStore(first).update([fresh])[0].dailyBaseline?.usedPercent).toBe(20);
    for (const changed of [
      reading("codex", 15), { ...fresh, identity: { accountId: "second" } },
      { ...fresh, planType: "other" }, { ...fresh, windows: [{ ...fresh.windows[0], resetsAt: iso(100) }] },
    ]) {
      expect(new UsageStore(first).update([changed])[0].dailyBaseline?.at).toBe(iso(0));
    }
  });

  it("prorates the final reset day and rejects expired or outdated readings", () => {
    const snap = reading("codex", 25);
    snap.windows[0].resetsAt = iso(24);
    const [current] = new UsageStore().update([snap]);
    expect(planner.providerState(current, {}, now)?.daily?.target).toBe(50);
    expect(planner.providerState(current, {}, now + hour)).toBeNull();
    current.windows[0].resetsAt = iso(0);
    expect(planner.providerState(current, {}, now)?.daily).toBeNull();
  });

  it("only suggests alternatives with usable quota, no projected shortfall and a positive allowance", () => {
    const [first, second] = new UsageStore().update([reading("claude"), reading("codex")]);
    first.windows.push({ name: "fiveHour", usedPercent: 95, resetsAt: iso(2),
      pace: { actualUsedPercent: 95, expectedUsedPercent: 60, deltaPercent: 35, stage: "ahead", etaSeconds: 100, willLastToReset: false } });
    const advice = () => planner.recommendations([first, second].map(s => planner.providerState(s, {}, now))
      .filter((p): p is Plan => p !== null), [], now).join(" ");
    expect(advice()).toContain("Consider Codex");
    second.status = "stale";
    expect(advice()).not.toContain("Consider Codex");
    second.status = "ok";
    second.windows.push({ name: "fiveHour", usedPercent: 99, resetsAt: iso(2) });
    expect(advice()).not.toContain("Consider Codex");
    expect(advice()).toContain("postponing");
  });

  it("flags overlapping sessions and cost concentration without misattributing model switches or partial prices", () => {
    const agent = { last: now, project: "Project 1", costUSD: 3, model: "latest",
      modelCosts: [{ model: "earlier", costUSD: 2 }, { model: "latest", costUSD: 1 }] };
    const recent = [agent, agent, agent];
    const advice = planner.recommendations([], recent, now).join(" ");
    expect(advice).toContain("3 recently active");
    expect(advice).toContain("earlier accounts for $6.00");
    expect(planner.recommendations([], [...recent, { ...agent, partialPricing: true }], now).join(" ")).not.toContain("accounts for");
  });

  it("bounds personal preferences and keeps them through portable settings import", () => {
    expect(normalizeSettings({ ...defaultSettings, budgetReservePercent: -1, weekendWeightPercent: 140 }))
      .toMatchObject({ budgetReservePercent: 0, weekendWeightPercent: 100 });
    const prefs = { budgetReservePercent: 8, weekendWeightPercent: 50, trackResetCredits: false };
    expect(sanitizeImportedSettings(prefs, "fixture")).toMatchObject(prefs);
  });
});

describe("saved reset credits", () => {
  it("sums eligible Claude grants, ignoring exhausted, paused, future and expired ones", () => {
    const grant = { resets_total: 3, resets_left: 2, paused: false, starts_at: iso(-10), ends_at: iso(10), id: "private" };
    const inventory = claudeResetInventory({ eligible: true, grants: [
      grant, { ...grant, resets_left: 0 }, { ...grant, paused: true }, { ...grant, starts_at: iso(2) },
      { ...grant, ends_at: iso(0) },
    ] }, now);
    expect(inventory).toEqual({ count: 2, expiries: [iso(10), iso(10)] });
    expect(claudeResetInventory({ eligible: false, grants: [grant] }, now)).toBeUndefined();
    expect(claudeResetInventory({ eligible: true, grants: [{ ...grant, ends_at: "unknown" }] }, now)).toBeUndefined();
  });

  it("keeps Codex reset availability separate from ordinary credits and ignores unusable expiries", () => {
    expect(codexResetInventory({ balance: 6 })).toBeUndefined();
    expect(codexResetInventory({ available_count: 2 }, now)).toEqual({ count: 2, expiries: [] });
    expect(codexResetInventory({ available_count: 4, credits: [
      { status: "available", expires_at: iso(48) }, { status: "used", expires_at: iso(5) },
      { status: "available", expires_at: iso(-1) }, { status: "available", expires_at: iso(6) },
      { status: "available", expires_at: null },
    ] }, now)).toEqual({ count: 3, expiries: [iso(6), iso(48)] });
    expect(codexResetInventory({ available_count: 900 })).toBeUndefined();
  });

  it("reminds once per upcoming expiry, defers during quiet hours and never uses stale inventory", () => {
    const settings = normalizeNotificationSettings(undefined);
    const engine = new NotificationEngine();
    const state = new NotificationStateStore();
    const snap = { ...reading("codex"), resetInventory: { count: 1, expiries: [iso(24)] } };
    const check = () => engine.evaluate({ current: [snap], previous: [snap], settings, now: new Date(now) }, state);
    expect(check()).toEqual([]);
    settings.rules.resetCreditExpiry = { enabled: true, cooldownMinutes: 0 };
    snap.status = "stale";
    expect(check()).toEqual([]);
    snap.status = "ok";
    settings.quietHours = { enabled: true, start: "11:00", end: "13:00" };
    expect(check()).toEqual([]);
    settings.quietHours.enabled = false;
    expect(check()).toMatchObject([{ ruleId: "resetCreditExpiry", provider: "codex" }]);
    expect(check()).toEqual([]);
    snap.resetInventory.expiries = [iso(80)];
    expect(check()).toEqual([]);
    snap.resetInventory.expiries = [iso(25)];
    expect(check()).toHaveLength(1);
  });
});

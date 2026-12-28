import { describe, expect, it } from "vitest";
import { normalizeCodexUsageResponse as codex } from "../src/providers/codex";
import { normalizeClaudeUsageResponse as claude } from "../src/providers/claude";
import { effectiveWindow } from "../src/usage/effectiveWindow";
import { snapshotEvent } from "../src/main/debugEvents";
import { amountText, formatLimit, limitPeriod, liveView, quotaDate } from "../src/providers/liveLimits";

const reset = "2026-12-29T00:00:00.000Z";
const win = (p: number, seconds = 18000) => ({ used_percent: p, limit_window_seconds: seconds, reset_at: Date.parse(reset) / 1000 });
const primary = { primary_window: win(30), secondary_window: win(33, 604800) };
const spark = { limit_name: "GPT-5.3-Codex-Spark", metered_feature: "codex-spark", rate_limit: { primary_window: win(99) } };
const model = (display_name: string, percent: unknown) => ({
  kind: "weekly_scoped", group: "weekly", scope: { model: { display_name } }, percent, resets_at: reset,
});

describe("live model limits and amounts", () => {
  it("keeps display metadata, balances, model windows and retry times out of quota history", () => {
    const snap = codex({ rate_limit: primary, additional_rate_limits: [spark], credits: { balance: "42.50" } });
    const live = { ...liveView(snap), liveAccount: { handle: "opaque", alias: "Studio", pinned: true }, retryAt: Date.now() };
    const raw = snapshotEvent(live);
    expect(raw.windows).toEqual(snap.windows);
    for (const key of ["Studio", "opaque", "Spark", "42.50", "credits", "retryAt", "liveAccount", "scopedLimits", "amounts"]) {
      expect(JSON.stringify(raw)).not.toContain(key);
    }
  });
  it("keeps a nearly exhausted model separate from both ordinary Codex windows", () => {
    const s = codex({ rate_limit: primary, additional_rate_limits: [spark], credits: { balance: "42.50" } });
    expect(s.windows.map(w => w.usedPercent)).toEqual([30, 33]);
    expect(effectiveWindow(s.windows)?.usedPercent).toBe(33);
    expect(s.scopedLimits).toMatchObject([{ label: "Spark", usedPercent: 99, windowSeconds: 18000, resetsAt: reset }]);
    expect(s.amounts).toEqual([{ kind: "balance", balance: 42.5, unit: "credits" }]);
  });

  it("preserves both intervals and keeps the tighter duplicate even if their positions are inverted", () => {
    const s = codex({ additional_rate_limits: [null, {}, spark,
      { ...spark, rate_limit: { primary_window: win(95, 604800), secondary_window: win(40) } },
      { limit_name: "Research", rate_limit: { primary_window: win(0, 3600), secondary_window: { used_percent: "bad" } } },
      { limit_name: "<script>", rate_limit: primary },
    ] });
    expect(s.status).toBe("ok");
    expect(s.scopedLimits?.map(v => [v.label, v.usedPercent, v.windowSeconds])).toEqual([
      ["Spark", 99, 18000], ["Spark", 95, 604800], ["Research", 0, 3600],
    ]);
    expect(effectiveWindow(s.windows)).toBeUndefined();
  });

  it.each([0, "0.00", 42.5, " 42.50 "])("supports a numeric or decimal balance alone (%s)", balance => {
    const s = codex({ credits: { balance, expires_at: reset } });
    expect(s.status).toBe("ok");
    expect(s.amounts).toMatchObject([{ kind: "balance", balance: Number(balance), expiresAt: reset }]);
    expect(s.windows).toEqual([]);
  });

  it("distinguishes no amount, zero, unlimited, explicit no cap and an unreported cap", () => {
    expect(codex({ credits: { has_credits: false } }).amounts).toEqual([{ kind: "balance", available: false, unit: "credits" }]);
    expect(codex({ credits: { unlimited: true } }).amounts).toMatchObject([{ unlimited: true }]);
    expect(codex({ individual_limit: { used: "0", limit: null } }).amounts).toEqual([
      { kind: "monthly", used: 0, limit: null, unit: "credits" },
    ]);
    expect(codex({ rate_limit: { individual_limit: { used: "22" } } }).amounts?.[0]).not.toHaveProperty("limit");
    expect(codex({ spend_control: { individual_limit: { limit: 0, used: 0 } } }).amounts?.[0].limit).toBe(0);
  });

  it("shows unknown usage for an explicit no-cap response and distinguishes availability from balance", () => {
    const monthly = codex({ individual_limit: { limit: null } });
    expect(liveView(monthly).amounts?.[0]).toMatchObject({ text: "Monthly credits · Usage unknown · No cap" });
    expect(amountText({ kind: "balance", available: true, unit: "credits" })).toBe("Balance unavailable");
    expect(amountText({ kind: "balance", available: false, unit: "credits" })).toBe("No credits available");
    expect(amountText({ kind: "monthly", used: 0, unit: "credits" })).toContain("Cap unknown");
    expect(claude({ extra_usage: { is_enabled: false, monthly_limit: null } }).amounts).toBeUndefined();
  });

  it("keeps provider precision near the limit and labels shorter or longer intervals", () => {
    expect([0, 0.01, 0.1, 41.56, 99.99, 100].map(formatLimit)).toEqual(["0%", "<0.1%", "0.1%", "41.6%", ">99%", "100%"]);
    expect([30, 1800, 18000, 86400, 604800].map(limitPeriod)).toEqual(["30s", "30m", "5h", "1d", "Weekly"]);
    expect(quotaDate("2026-02-30T00:00:00Z")).toBeUndefined();
    expect(quotaDate("2026-07-14T08:55:30.022857+02:00")).toBe("2026-07-14T06:55:30.022Z");
    expect(quotaDate("2028-02-29")).toBe("2028-02-29T00:00:00.000Z");
    expect(quotaDate(0)).toBeUndefined();
    expect(quotaDate(String(Date.parse(reset)))).toBe(reset);
    expect(quotaDate("9999999999999999999999999")).toBeUndefined();
  });

  it("keeps the prepaid amount, member spending cap and saved resets separate", () => {
    const s = codex({
      credits: { balance: "12.45" }, individual_limit: { used: "2.50", limit: "50", resets_at: reset },
      rate_limit: { individual_limit: { used: 1, limit: 99 } }, rate_limit_reset_credits: { available_count: 21 },
    });
    expect(s.amounts).toEqual([
      { kind: "balance", balance: 12.45, unit: "credits" },
      { kind: "monthly", used: 2.5, limit: 50, unit: "credits", resetsAt: reset },
    ]);
  });

  it.each([false, "", -1, "1e10", ".3.0", "44 USD", Number.NaN, Number.POSITIVE_INFINITY, {}, []])(
    "discards invalid optional fields without losing valid windows (%j)", balance => {
      const s = codex({ credits: { balance }, rate_limit: primary, additional_rate_limits: [false, null, {}, spark] });
      expect(s.status).toBe("ok");
      expect(s.amounts).toBeUndefined();
      expect(s.scopedLimits).toHaveLength(1);
      expect(s.windows.map(w => w.usedPercent)).toEqual([30, 33]);
    },
  );

  it("discards impossible dates and keeps known values", () => {
    const s = codex({ rate_limit: { primary_window: { ...win(15), reset_at: 1e99 } },
      additional_rate_limits: [{ ...spark, rate_limit: { primary_window: { ...win(90), reset_at: Infinity } } }] });
    expect(s.windows[0]).toMatchObject({ usedPercent: 15 });
    expect(s.windows[0].resetsAt).toBeUndefined();
    expect(s.scopedLimits?.[0].resetsAt).toBeUndefined();
  });

  it("accepts flat and scoped Claude windows alone, including fractional and zero percentages", () => {
    const s = claude({ seven_day_sonnet: { utilization: 96 }, seven_day_opus: { utilization: 98, resets_at: reset },
      limits: [null, {}, model("All models", 95), model("Sonnet", 90), model("Fable", 0.5), model("other", false)],
      seven_day_oauth_apps: { utilization: 0 }, seven_day_breakdown: { utilization: 90 } });
    expect(s.status).toBe("ok");
    expect(s.windows).toEqual([]);
    expect(s.scopedLimits?.map(l => [l.label, l.usedPercent])).toEqual([
      ["Opus", 98], ["Sonnet", 96], ["Fable", 0.5], ["OAuth apps", 0],
    ]);
    expect(s.scopedLimits?.every(l => l.windowSeconds === 604800)).toBe(true);
    expect(s.scopedLimits?.find(l => l.label === "Fable")?.resetsAt).toBe(reset);
  });

  it("understands minor units for Claude spending while retaining the legacy percentage", () => {
    const s = claude({ five_hour: { utilization: 5 }, seven_day: { utilization: 10 },
      extra_usage: { used_credits: "4250", monthly_limit: 10000, currency: "eur", is_enabled: true } });
    expect(s.amounts).toEqual([{ kind: "extra", unit: "EUR", used: 42.5, limit: 100 }]);
    expect(s.windows[2]).toMatchObject({ name: "credits", usedPercent: 42.5 });
    expect(effectiveWindow(s.windows)?.usedPercent).toBe(10);
    expect(claude({ extra_usage: { used_credits: 0, monthly_limit: null, is_enabled: true } }).amounts)
      .toEqual([{ kind: "extra", unit: "USD", used: 0, limit: null }]);
    expect(claude({ extra_usage: { is_enabled: false, monthly_limit: 900, used_credits: 200 } }).amounts).toBeUndefined();
  });
});

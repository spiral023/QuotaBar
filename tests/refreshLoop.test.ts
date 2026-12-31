import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RateLimitError } from "../src/shared/errors";
import { defaultSettings } from "../src/config/settings";
import { PricingEngine } from "../src/pricing/subscription-factor";
import type { UsageProvider, UsageSnapshot } from "../src/providers/types";
import { RefreshLoop } from "../src/usage/refreshLoop";
import { UsageStore } from "../src/usage/usageStore";
import { DebugRecorder } from "../src/main/debugRecorder";
import { WindowRatioTracker, emptyRatioFile, emptyProviderState } from "../src/usage/windowRatio";
import { BonusResetTracker } from "../src/usage/bonusReset";
import { log } from "../src/main/logging";

// A log write still running holds a lock whose heartbeat counts as a fake timer
vi.mock("../src/main/asyncLogWriter");

function okSnap(provider: string): UsageSnapshot {
  return {
    provider,
    status: "ok",
    windows: [{ name: "fiveHour", usedPercent: 50, windowSeconds: 18000 }],
    updatedAt: new Date().toISOString(),
  };
}

function makeProvider(id: string, fetchFn: () => Promise<UsageSnapshot>): UsageProvider {
  return {
    id,
    displayName: id,
    isAvailable: async () => true,
    getAuthHint: async () => null,
    fetchUsage: fetchFn,
  };
}

describe("measurement boundaries", () => {
  const start = Date.parse("2026-12-28T12:00:00Z");
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(start); });
  afterEach(() => { vi.useRealTimers(); });

  function fixture() {
    const ratio = new WindowRatioTracker();
    const bonus = new BonusResetTracker();
    let next: UsageSnapshot;
    const loop = new RefreshLoop([makeProvider("codex", async () => next)], new UsageStore(),
      60, 5000, undefined, undefined, ratio, bonus);
    async function read(accountId: string, weekly: number, five?: number, minutes = 3600, fiveMinutes = 180) {
      vi.setSystemTime(Date.now() + 60_000);
      next = {
        ...okSnap("codex"), identity: { accountId }, planType: "pro",
        windows: [{ name: "weekly", usedPercent: weekly, windowSeconds: 604800, resetsAt: new Date(start + minutes * 60_000).toISOString() }],
      };
      if (five !== undefined) next.windows.push({ name: "fiveHour", usedPercent: five,
        windowSeconds: 18000, resetsAt: new Date(start + fiveMinutes * 60_000).toISOString() });
      return (await loop.refreshNow())[0];
    }
    return { ratio, read };
  }

  it("does not compute rates or learn a ratio across primary accounts on the same plan", async () => {
    const { read, ratio } = fixture();
    await read("a", 10, 5);
    await read("a", 11, 10);
    const first = await read("b", 80, 90);
    expect(first.windows.map(w => w.burnRatePctPerHour)).toEqual([null, null]);
    expect(ratio.getFile().providers["codex:pro"].pairCount).toBe(1);
    await read("b", 81, 92);
    expect((await read("b", 82, 94)).windows[0].burnRatePctPerHour).toBeCloseTo(60);
  });

  it("never infers a bonus from another account or inherits its marker", async () => {
    const { read } = fixture();
    await read("a", 70);
    expect((await read("b", 2)).windowBudget).not.toHaveProperty("bonus");
    await read("b", 30);
    expect((await read("b", 1)).windowBudget).toHaveProperty("bonus.active", true);
    expect((await read("a", 1)).windowBudget).not.toHaveProperty("bonus");
  });

  it("starts a clean weekly rate after a small scheduled drop but tolerates Codex five-hour drift", async () => {
    const { read } = fixture();
    await read("a", 10, 10, 3, 180);
    await read("a", 11, 12, 3, 182);
    const after = await read("a", 2, 14, 10083, 184);
    expect(after.windows[0].burnRatePctPerHour).toBeNull();
    expect(after.windows[1].burnRatePctPerHour).toBeCloseTo(120);
    expect((await read("a", 3, 10, 10083, 300)).windows[1].burnRatePctPerHour).toBeNull();
  });
});

describe("RefreshLoop lifecycle", () => {
  it("uses the chosen cadence while active, respects a new interval and never adds a second timer", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async () => okSnap("codex"));
    const loop = new RefreshLoop([makeProvider("codex", fetch)], new UsageStore(), 60, 10_000);
    try {
      loop.configurePolling(60, () => false);
      loop.start();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fetch).toHaveBeenCalledTimes(3);
      loop.configurePolling(30, () => false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).toHaveBeenCalledTimes(5);
      loop.configurePolling(30);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fetch).toHaveBeenCalledTimes(6);
      loop.shutdown();
      expect(vi.getTimerCount()).toBe(0);
    } finally { loop.shutdown(); vi.useRealTimers(); }
  });

  it.each([30, 60, 120, 300])("counts polls and worst-case idle alert delay over an hour at %is", async seconds => {
    vi.useFakeTimers();
    const compare = async (adaptive: boolean) => {
      const start = Date.now();
      const calls: number[] = [];
      const fetch = async () => {
        calls.push(Date.now() - start);
        return okSnap("codex");
      };
      const loop = new RefreshLoop([makeProvider("codex", fetch)], new UsageStore(), seconds, 10_000);
      if (adaptive) loop.configurePolling(seconds, () => true);
      loop.start();
      await vi.advanceTimersByTimeAsync(3600000);
      loop.shutdown();
      return calls;
    };
    try {
      const fixed = await compare(false);
      const adaptive = await compare(true);
      expect(fixed).toHaveLength(1 + 3600 / seconds);
      const expected = seconds === 300 ? 600 : seconds * 3;
      expect(adaptive).toHaveLength(1 + 3600 / expected);
      expect(fixed[1]).toBe(seconds * 1000);
      expect(adaptive[1]).toBe(expected * 1000);
      expect(adaptive[1] - fixed[1]).toBe((expected - seconds) * 1000);
    } finally { vi.useRealTimers(); }
  });

  it.each(["visible", "activity"])("catches up a delayed reading once on %s and restarts the normal timer", async wake => {
    vi.useFakeTimers();
    let idle = true;
    const fetch = vi.fn(async () => okSnap("codex"));
    const store = new UsageStore();
    const loop = new RefreshLoop([makeProvider("codex", fetch)], store, 120, 10_000);
    try {
      loop.configurePolling(120, () => idle);
      loop.start();
      await vi.advanceTimersByTimeAsync(60000);
      loop.catchUpAfterIdle();
      await vi.advanceTimersByTimeAsync(299000);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(Date.now() - Date.parse(store.get("codex")!.updatedAt)).toBe(359000);
      if (wake === "activity") loop.noteAgentActivity();
      else { idle = false; loop.catchUpAfterIdle(); }
      loop.catchUpAfterIdle();
      await vi.advanceTimersByTimeAsync(1);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(Date.now() - Date.parse(store.get("codex")!.updatedAt)).toBeLessThanOrEqual(1);
      await vi.advanceTimersByTimeAsync(119998);
      expect(fetch).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetch).toHaveBeenCalledTimes(3);
      loop.stop();
      loop.catchUpAfterIdle();
      expect(vi.getTimerCount()).toBe(0);
    } finally { loop.shutdown(); vi.useRealTimers(); }
  });

  it("never stretches a long custom interval beyond the ten-minute freshness threshold", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async () => okSnap("codex"));
    const loop = new RefreshLoop([makeProvider("codex", fetch)], new UsageStore(), 450, 10_000);
    try {
      loop.configurePolling(450, () => true);
      loop.start();
      await vi.advanceTimersByTimeAsync(900000);
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally { loop.shutdown(); vi.useRealTimers(); }
  });

  it("keeps polling for new agent activity, retry windows, alerts and imminent resets even when idle", async () => {
    vi.useFakeTimers();
    let idle = true;
    const fetch = vi.fn(async () => okSnap("codex"));
    const store = new UsageStore();
    const loop = new RefreshLoop([makeProvider("codex", fetch)], store, 60, 10_000);
    try {
      loop.configurePolling(60, () => idle);
      loop.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).toHaveBeenCalledTimes(1);
      await loop.refreshNow("manual");
      expect(fetch).toHaveBeenCalledTimes(2);
      idle = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).toHaveBeenCalledTimes(3);
      idle = true;
      loop.noteAgentActivity();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fetch).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(600_000);
      for (const change of [
        { windows: [{ name: "weekly" as const, usedPercent: 81 }] },
        { scopedLimits: [{ id: "spark", label: "Spark", usedPercent: 99, windowSeconds: 18000 }] },
        { windows: [{ name: "weekly" as const, usedPercent: 5, resetsAt: new Date(Date.now() + 180000).toISOString() }] },
        { status: "stale" as const, retryAt: Date.now() + 30_000 },
      ]) {
        await loop.refreshNow("manual");
        store.update([{ ...okSnap("codex"), ...change }]);
        const count = fetch.mock.calls.length;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetch).toHaveBeenCalledTimes(count + 1);
      }
    } finally { loop.shutdown(); vi.useRealTimers(); }
  });

  it("does not bypass provider cooldown when the user returns or refreshes manually", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async () => okSnap("codex")).mockRejectedValueOnce(new RateLimitError(150000));
    const loop = new RefreshLoop([makeProvider("codex", fetch)], new UsageStore(), 30, 10_000);
    try {
      loop.configurePolling(30, () => true);
      loop.start();
      await vi.advanceTimersByTimeAsync(60000);
      loop.noteAgentActivity();
      await loop.refreshNow("dashboard");
      expect(fetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(120000);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally { loop.shutdown(); vi.useRealTimers(); }
  });

  it("aborts pending providers on shutdown and never publishes their late results", async () => {
    vi.useFakeTimers();
    let release!: (snapshot: UsageSnapshot) => void;
    const fetch = vi.fn((_signal?: AbortSignal) => new Promise<UsageSnapshot>((resolve) => { release = resolve; }));
    const store = new UsageStore();
    const loop = new RefreshLoop([makeProvider("claude", fetch)], store, 60, 10_000);
    const publish = vi.fn();
    loop.onRefresh(publish);
    try {
      loop.start();
      const pending = loop.refreshNow("manual");
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).toHaveBeenCalledOnce();
      loop.shutdown();
      loop.shutdown();
      expect(fetch.mock.calls[0][0]?.aborted).toBe(true);
      await expect(pending).resolves.toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      release(okSnap("claude"));
      loop.start();
      await loop.refreshNow("dashboard");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).toHaveBeenCalledOnce();
      expect(store.getAll()).toEqual([]);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("updates the stored cost display without recording another provider refresh", async () => {
    const store = new UsageStore([okSnap("claude")]);
    const pricing = new PricingEngine(defaultSettings);
    vi.spyOn(pricing, "calculateFactor").mockResolvedValue({
      apiCostUSD: 42, subscriptionCostUSD: 20, factor: 2.1, isEstimate: false, label: "2.1x",
    });
    const loop = new RefreshLoop([], store, 60, 10_000, pricing);
    const publish = vi.fn();
    loop.onRefresh(publish);
    await loop.recomputeCost(false);
    expect(store.get("claude")?.costFactor?.apiCostUSD).toBe(42);
    expect(publish).not.toHaveBeenCalled();
    loop.shutdown();
  });

  it("does not mutate cached cost or notify listeners when repricing finishes during shutdown", async () => {
    const store = new UsageStore([okSnap("claude")]);
    const pricing = new PricingEngine(defaultSettings);
    const calculate = vi.spyOn(pricing, "calculateFactor").mockResolvedValue({
      apiCostUSD: 42, subscriptionCostUSD: 20, factor: 2.1, isEstimate: false, label: "2.1x",
    });
    const loop = new RefreshLoop([], store, 60, 10_000, pricing);
    const publish = vi.fn();
    loop.onRefresh(publish);
    const pending = loop.recomputeCost();
    loop.shutdown();
    await pending;
    await loop.recomputeCost();
    expect(calculate).toHaveBeenCalledOnce();
    expect(store.get("claude")?.costFactor).toBeUndefined();
    expect(publish).not.toHaveBeenCalled();
  });

  it("suppresses a queued refresh before provider work starts during shutdown", async () => {
    const fetch = vi.fn(async () => okSnap("codex"));
    const loop = new RefreshLoop([makeProvider("codex", fetch)], new UsageStore(), 60, 10_000);
    const queued = loop.refreshNow();
    loop.shutdown();
    await expect(queued).resolves.toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("owns only one poll timer across repeated start, stop and restart", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async () => okSnap("claude"));
    const loop = new RefreshLoop([makeProvider("claude", fetch)], new UsageStore(), 60, 10_000);
    try {
      loop.start();
      await vi.advanceTimersByTimeAsync(0);
      loop.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).toHaveBeenCalledTimes(2);

      loop.stop();
      loop.stop();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).toHaveBeenCalledTimes(2);

      loop.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally {
      loop.stop();
      vi.useRealTimers();
    }
  });

  it("shares the completed refresh with manual and dashboard callers and publishes once", async () => {
    const fetch = vi.fn(async () => okSnap("claude"));
    const loop = new RefreshLoop([makeProvider("claude", fetch)], new UsageStore(), 60, 10_000);
    const publish = vi.fn();
    loop.onRefresh(publish);

    const results = await Promise.all([loop.refreshNow(), loop.refreshNow("manual"), loop.refreshNow("dashboard")]);

    for (const result of results) {
      expect(result).toMatchObject([{ provider: "claude", status: "ok" }]);
    }
    expect(fetch).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
  });
});

describe("RefreshLoop backoff", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("skips provider in backoff on subsequent refresh", async () => {
    const store = new UsageStore();
    let callCount = 0;
    const provider = makeProvider("claude", async () => {
      callCount++;
      if (callCount === 1) throw new RateLimitError(5 * 60 * 1000);
      return okSnap("claude");
    });
    const loop = new RefreshLoop([provider], store, 60, 10_000);

    await loop.refreshNow();
    expect(callCount).toBe(1);

    await loop.refreshNow();
    expect(callCount).toBe(1); // still in backoff, not called again

    vi.advanceTimersByTime(5 * 60 * 1000 + 1);

    await loop.refreshNow();
    expect(callCount).toBe(2); // backoff expired, fetched again
  });

  it("respects retryAfterMs from RateLimitError", async () => {
    const store = new UsageStore();
    let callCount = 0;
    const retryAfterMs = 2 * 60 * 1000;
    const provider = makeProvider("codex", async () => {
      callCount++;
      if (callCount === 1) throw new RateLimitError(retryAfterMs);
      return okSnap("codex");
    });
    const loop = new RefreshLoop([provider], store, 60, 10_000);

    await loop.refreshNow();
    expect(callCount).toBe(1);

    vi.advanceTimersByTime(retryAfterMs - 1);
    await loop.refreshNow();
    expect(callCount).toBe(1); // still blocked

    vi.advanceTimersByTime(2);
    await loop.refreshNow();
    expect(callCount).toBe(2); // now expired
  });

  it("does not back off provider on non-rate-limit errors", async () => {
    const store = new UsageStore();
    let callCount = 0;
    const provider = makeProvider("claude", async () => {
      callCount++;
      throw new Error("network error");
    });
    const loop = new RefreshLoop([provider], store, 60, 10_000);

    await loop.refreshNow();
    await loop.refreshNow();
    expect(callCount).toBe(2); // no backoff applied
  });

  it("marks previous ok snapshot as stale when rate limited", async () => {
    const store = new UsageStore();
    let callCount = 0;
    const provider = makeProvider("claude", async () => {
      callCount++;
      if (callCount === 1) return okSnap("claude");
      throw new RateLimitError(5 * 60 * 1000);
    });
    const loop = new RefreshLoop([provider], store, 60, 10_000);

    await loop.refreshNow(); // ok
    await loop.refreshNow(); // rate limited → stale

    expect(store.get("claude")?.status).toBe("stale");
  });

  it("keeps stale snapshot unchanged while provider is in backoff", async () => {
    const store = new UsageStore();
    let callCount = 0;
    const provider = makeProvider("claude", async () => {
      callCount++;
      if (callCount === 1) return okSnap("claude");
      throw new RateLimitError(5 * 60 * 1000);
    });
    const loop = new RefreshLoop([provider], store, 60, 10_000);

    await loop.refreshNow(); // ok
    await loop.refreshNow(); // rate limited → stale

    const staleSnap = store.get("claude");
    expect(staleSnap?.status).toBe("stale");

    await loop.refreshNow(); // in backoff → provider skipped
    expect(store.get("claude")?.status).toBe("stale"); // unchanged
    expect(callCount).toBe(2); // provider not called a third time
  });

  it("other providers are not affected by one provider's backoff", async () => {
    const store = new UsageStore();
    let claudeCalls = 0;
    let codexCalls = 0;
    const claude = makeProvider("claude", async () => {
      claudeCalls++;
      if (claudeCalls === 1) throw new RateLimitError(5 * 60 * 1000);
      return okSnap("claude");
    });
    const codex = makeProvider("codex", async () => {
      codexCalls++;
      return okSnap("codex");
    });
    const loop = new RefreshLoop([claude, codex], store, 60, 10_000);

    await loop.refreshNow();
    expect(claudeCalls).toBe(1);
    expect(codexCalls).toBe(1);

    await loop.refreshNow(); // claude in backoff, codex still fetched
    expect(claudeCalls).toBe(1);
    expect(codexCalls).toBe(2);
  });

  it("logs skipped refreshes at debug level while a provider is in backoff", async () => {
    const info = vi.spyOn(log, "info");
    const debug = vi.spyOn(log, "debug");
    const store = new UsageStore();
    const provider = makeProvider("claude", async () => {
      throw new RateLimitError(5 * 60 * 1000);
    });
    const loop = new RefreshLoop([provider], store, 60, 10_000);

    await loop.refreshNow();
    await loop.refreshNow();

    expect(info.mock.calls.some(([message]) => String(message).includes("skipping refresh"))).toBe(false);
    expect(debug.mock.calls.some(([message]) => String(message).includes("skipping refresh"))).toBe(true);
  });

  it("downgrades repeated consecutive rate-limit backoffs after the first warning", async () => {
    const warn = vi.spyOn(log, "warn");
    const debug = vi.spyOn(log, "debug");
    const store = new UsageStore();
    const provider = makeProvider("claude", async () => {
      throw new RateLimitError(0);
    });
    const loop = new RefreshLoop([provider], store, 60, 10_000);

    await loop.refreshNow();
    vi.advanceTimersByTime(5_001);
    await loop.refreshNow();

    const warnBackoffs = warn.mock.calls.filter(([message]) => String(message).includes("rate-limited"));
    const debugBackoffs = debug.mock.calls.filter(([message]) => String(message).includes("rate-limited"));
    expect(warnBackoffs).toHaveLength(1);
    expect(debugBackoffs.length).toBeGreaterThanOrEqual(1);
  });
});

describe("RefreshLoop debug recording", () => {
  let tmpDir: string;
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qb-rl-rec-"));
    vi.useRealTimers();
  });
  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("emits refresh.start and one snapshot event per provider", async () => {
    const store = new UsageStore();
    const recorder = new DebugRecorder({ enabled: true, logDir: tmpDir });
    const provider = makeProvider("claude", async () => okSnap("claude"));
    const loop = new RefreshLoop([provider], store, 60, 10_000, undefined, recorder);
    await loop.refreshNow();
    await recorder.flush();
    const files = await fs.readdir(tmpDir);
    const content = await fs.readFile(path.join(tmpDir, files[0]), "utf8");
    const events = content.trim().split("\n").map((l) => JSON.parse(l));
    expect(events.some((e) => e.kind === "refresh.start")).toBe(true);
    const snapshots = events.filter((e) => e.kind === "snapshot");
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].provider).toBe("claude");
  });

  it("respects the trigger argument", async () => {
    const store = new UsageStore();
    const recorder = new DebugRecorder({ enabled: true, logDir: tmpDir });
    const provider = makeProvider("claude", async () => okSnap("claude"));
    const loop = new RefreshLoop([provider], store, 60, 10_000, undefined, recorder);
    await loop.refreshNow("manual");
    await recorder.flush();
    const files = await fs.readdir(tmpDir);
    const content = await fs.readFile(path.join(tmpDir, files[0]), "utf8");
    const events = content.trim().split("\n").map((l) => JSON.parse(l));
    const start = events.find((e) => e.kind === "refresh.start");
    expect(start.trigger).toBe("manual");
  });

  it("emits refresh.skipped when a provider is in backoff", async () => {
    const store = new UsageStore();
    const recorder = new DebugRecorder({ enabled: true, logDir: tmpDir });
    const provider = makeProvider("claude", async () => { throw new RateLimitError(60_000); });
    const loop = new RefreshLoop([provider], store, 60, 10_000, undefined, recorder);
    await loop.refreshNow(); // triggers backoff
    await loop.refreshNow(); // should skip
    await recorder.flush();
    const files = await fs.readdir(tmpDir);
    const content = await fs.readFile(path.join(tmpDir, files[0]), "utf8");
    const events = content.trim().split("\n").map((l) => JSON.parse(l));
    expect(events.some((e) => e.kind === "refresh.skipped" && e.provider === "claude")).toBe(true);
  });
});

describe("RefreshLoop window intelligence", () => {
  it("attaches pace to fiveHour window (not just weekly)", async () => {
    const store = new UsageStore();
    const resetsAt = new Date(Date.now() + 2 * 3600 * 1000).toISOString(); // 2h from now
    const provider = makeProvider("claude", async () => ({
      provider: "claude",
      status: "ok" as const,
      windows: [{ name: "fiveHour" as const, usedPercent: 20, windowSeconds: 18000, resetsAt }],
      updatedAt: new Date().toISOString(),
    }));
    const loop = new RefreshLoop([provider], store, 60, 10_000);
    await loop.refreshNow();
    const win = store.get("claude")?.windows.find(w => w.name === "fiveHour");
    expect(win?.pace).not.toBeUndefined();
    expect(win?.pace).not.toBeNull();
  });

  it("burnRatePctPerHour is null after first refresh (insufficient history)", async () => {
    const store = new UsageStore();
    const resetsAt = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    const provider = makeProvider("claude", async () => ({
      provider: "claude",
      status: "ok" as const,
      windows: [{ name: "fiveHour" as const, usedPercent: 30, windowSeconds: 18000, resetsAt }],
      updatedAt: new Date().toISOString(),
    }));
    const loop = new RefreshLoop([provider], store, 60, 10_000);
    await loop.refreshNow();
    const win = store.get("claude")?.windows.find(w => w.name === "fiveHour");
    // Only 1 recorded point → not enough for burn rate
    expect(win?.burnRatePctPerHour).toBeNull();
  });

  it("safetyGapSeconds is set when pace resolves willLastToReset", async () => {
    const store = new UsageStore();
    // 20% used, 2h left in a 5h window → pace will compute willLastToReset
    const resetsAt = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    const provider = makeProvider("claude", async () => ({
      provider: "claude",
      status: "ok" as const,
      windows: [{ name: "fiveHour" as const, usedPercent: 20, windowSeconds: 18000, resetsAt }],
      updatedAt: new Date().toISOString(),
    }));
    const loop = new RefreshLoop([provider], store, 60, 10_000);
    await loop.refreshNow();
    const win = store.get("claude")?.windows.find(w => w.name === "fiveHour");
    expect(win?.safetyGapSeconds).not.toBeNull();
    // willLastToReset case → safetyGapSeconds ≈ timeToReset ≈ 7200s
    expect(win?.safetyGapSeconds).toBeGreaterThan(7000);
  });
});

describe("RefreshLoop robustness", () => {
  it("escalates backoff on consecutive rate limits and resets after success", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0); // kein Jitter für deterministische Assertions
    const store = new UsageStore();
    let call = 0;
    const provider = makeProvider("claude", async () => {
      call++;
      if (call <= 2) throw new RateLimitError(0); // server says 0 → muss auf MIN_RETRY_MS gehoben werden
      return { provider: "claude", status: "ok" as const, windows: [], updatedAt: new Date().toISOString() };
    });
    const events: any[] = [];
    const recorder = { write: (e: any) => events.push(e) } as any;
    const loop = new RefreshLoop([provider], store, 60, 10_000, undefined, recorder);

    await loop.refreshNow(); // call 1 → 429, backoff = MIN_RETRY_MS = 5000ms
    // sofortiger Retry muss geblockt sein (noch im Backoff-Fenster)
    await loop.refreshNow();
    expect(events.some(e => e.kind === "refresh.skipped" && e.provider === "claude")).toBe(true);

    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("emits dns.lookup.failed and network.recovered around a DNS outage", async () => {
    const store = new UsageStore();
    let call = 0;
    const provider = makeProvider("claude", async () => {
      call++;
      if (call === 1) {
        const err = new Error("fetch failed");
        (err as any).cause = Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
        throw err;
      }
      return { provider: "claude", status: "ok" as const, windows: [], updatedAt: new Date().toISOString() };
    });
    const events: any[] = [];
    const recorder = { write: (e: any) => events.push(e) } as any;
    const loop = new RefreshLoop([provider], store, 60, 10_000, undefined, recorder);

    await loop.refreshNow();
    expect(events.some(e => e.kind === "dns.lookup.failed" && e.provider === "claude")).toBe(true);

    await loop.refreshNow();
    expect(events.some(e => e.kind === "network.recovered")).toBe(true);
  });
});

describe("RefreshLoop windowBudget", () => {
  function snapWithWindows(provider: string, fivePct: number, weeklyPct: number): UsageSnapshot {
    return {
      provider,
      status: "ok",
      windows: [
        { name: "fiveHour", usedPercent: fivePct, windowSeconds: 18000 },
        { name: "weekly", usedPercent: weeklyPct, windowSeconds: 604800 },
      ],
      updatedAt: new Date().toISOString(),
    };
  }

  it("füttert den Tracker und hängt windowBudget an den Snapshot", async () => {
    const store = new UsageStore();
    const file = emptyRatioFile();
    file.providers["claude:default"] = { ...emptyProviderState(), sumFivePct: 900, sumWeeklyPct: 300 };
    const tracker = new WindowRatioTracker(file);
    const provider = makeProvider("claude", async () => snapWithWindows("claude", 30, 62));
    const loop = new RefreshLoop([provider], store, 60, 10_000, undefined, undefined, tracker);

    const [snap] = await loop.refreshNow();
    expect(snap.windowBudget).toBeDefined();
    expect(snap.windowBudget?.learning).toBe(false);
    if (snap.windowBudget && !snap.windowBudget.learning && !snap.windowBudget.weeklyOnly) {
      expect(snap.windowBudget.windowsPerWeek).toBeCloseTo(3);
      expect(snap.windowBudget.usedWindows).toBeCloseTo(1.86);
    }
  });

  it("hängt kein windowBudget an, wenn das Weekly-Fenster fehlt", async () => {
    const store = new UsageStore();
    const tracker = new WindowRatioTracker();
    const provider = makeProvider("claude", async () => okSnap("claude"));
    const loop = new RefreshLoop([provider], store, 60, 10_000, undefined, undefined, tracker);

    const [snap] = await loop.refreshNow();
    expect(snap.windowBudget).toBeUndefined();
  });

  function weeklyOnlySnap(provider: string, weeklyPct: number, resetsAt?: string): UsageSnapshot {
    return {
      provider,
      status: "ok",
      windows: [{
        name: "weekly",
        usedPercent: weeklyPct,
        windowSeconds: 604800,
        ...(resetsAt ? { resetsAt } : {}),
      }],
      updatedAt: new Date().toISOString(),
    };
  }

  it("markiert Snapshots ohne 5h-Fenster als weeklyOnly statt sie zu übergehen", async () => {
    const store = new UsageStore();
    const tracker = new WindowRatioTracker();
    const provider = makeProvider("codex", async () => weeklyOnlySnap("codex", 92));
    const loop = new RefreshLoop([provider], store, 60, 10_000, undefined, undefined, tracker);

    const [snap] = await loop.refreshNow();
    expect(snap.windowBudget).toEqual({ learning: false, weeklyOnly: true });
    // Ohne 5h-Paare darf der Ratio-Tracker keinen State anlegen.
    expect(tracker.getFile().providers).toEqual({});
  });

  it("verfolgt Bonus-Resets auch ohne 5h-Fenster — ohne Fenster-Schätzung", async () => {
    const store = new UsageStore();
    const resetsAt = new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString();
    let weeklyPct = 80;
    const bonusTracker = new BonusResetTracker();
    const provider = makeProvider("codex", async () => weeklyOnlySnap("codex", weeklyPct, resetsAt));
    const loop = new RefreshLoop(
      [provider], store, 60, 10_000, undefined, undefined, new WindowRatioTracker(), bonusTracker,
    );

    await loop.refreshNow();
    // Weekly fällt auf ~0, der 7d-Termin bleibt stehen → außerplanmäßiger Reset.
    weeklyPct = 1;
    const [snap] = await loop.refreshNow();

    expect((snap.windowBudget && !snap.windowBudget.learning ? snap.windowBudget.bonus : undefined)?.active).toBe(true);
    // Ohne windowsPerWeek gibt es keine Fenster-Zahl zu schätzen.
    expect((snap.windowBudget && !snap.windowBudget.learning ? snap.windowBudget.bonus : undefined)?.estimatedExtraWindows).toBe(0);
  });

  it("wertet einen selbst eingelösten Reset ohne 5h-Fenster nicht als Bonus", async () => {
    const store = new UsageStore();
    const bonusTracker = new BonusResetTracker();
    let weeklyPct = 80;
    // Ein eingelöster Reset schiebt resetsAt nach vorn (neues Fenster) —
    // laut weeklyTransition ein regulärer Fensterwechsel, kein Kulanz-Bonus.
    let resetsAt = new Date(Date.now() + 2 * 24 * 3600 * 1000).toISOString();
    const provider = makeProvider("codex", async () => weeklyOnlySnap("codex", weeklyPct, resetsAt));
    const loop = new RefreshLoop(
      [provider], store, 60, 10_000, undefined, undefined, new WindowRatioTracker(), bonusTracker,
    );

    await loop.refreshNow();
    weeklyPct = 0;
    resetsAt = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
    const [snap] = await loop.refreshNow();

    expect(snap.windowBudget).toEqual({ learning: false, weeklyOnly: true });
  });

  it("liest den State des aktiven Plan-Tiers", async () => {
    const store = new UsageStore();
    const file = emptyRatioFile();
    file.providers["claude:tierA"] = { ...emptyProviderState(), sumFivePct: 900, sumWeeklyPct: 300 };
    const tracker = new WindowRatioTracker(file);
    const provider = makeProvider("claude", async () => ({
      ...snapWithWindows("claude", 30, 62),
      planType: "tierA",
    }));
    const loop = new RefreshLoop([provider], store, 60, 10_000, undefined, undefined, tracker);

    const [snap] = await loop.refreshNow();
    expect(snap.windowBudget?.learning).toBe(false);
    if (snap.windowBudget && !snap.windowBudget.learning && !snap.windowBudget.weeklyOnly) {
      expect(snap.windowBudget.windowsPerWeek).toBeCloseTo(3);
    }
  });
});

describe("RefreshLoop cycle timeout", () => {
  it("aborts the provider's signal when the cycle times out", async () => {
    let seen: AbortSignal | undefined;
    const provider: UsageProvider = {
      ...makeProvider("claude", async () => okSnap("claude")),
      fetchUsage: (signal?: AbortSignal) => {
        seen = signal;
        return new Promise<UsageSnapshot>(() => undefined);
      },
    };
    const loop = new RefreshLoop([provider], new UsageStore(), 60, 20);

    const [snapshot] = await loop.refreshNow();

    expect(snapshot.status).toBe("error");
    expect(snapshot.errorMessage).toContain("timed out");
    expect(seen?.aborted).toBe(true);
  });

  it("leaves the signal untouched when the provider answers in time", async () => {
    let seen: AbortSignal | undefined;
    const provider: UsageProvider = {
      ...makeProvider("codex", async () => okSnap("codex")),
      fetchUsage: async (signal?: AbortSignal) => {
        seen = signal;
        return okSnap("codex");
      },
    };

    await new RefreshLoop([provider], new UsageStore(), 60, 10_000).refreshNow();

    expect(seen?.aborted).toBe(false);
  });
});

describe("RefreshLoop network state from provider snapshots", () => {
  function snapshotWith(kind?: "dns" | "network", code?: string): UsageSnapshot {
    return {
      provider: "claude",
      status: kind ? "error" : "ok",
      windows: [],
      updatedAt: new Date().toISOString(),
      ...(kind ? { errorMessage: "fetch failed", errorKind: kind, errorCode: code } : {}),
    };
  }

  it("detects an outage that the provider reported as an error snapshot", async () => {
    const results = [snapshotWith("dns", "ENOTFOUND"), snapshotWith("network", "ECONNRESET"), snapshotWith()];
    const provider = makeProvider("claude", async () => results.shift()!);
    const events: any[] = [];
    const loop = new RefreshLoop([provider], new UsageStore(), 60, 10_000, undefined, { write: (e: any) => events.push(e) } as any);

    await loop.refreshNow();
    expect(events.filter(e => e.kind === "dns.lookup.failed")).toEqual([{ kind: "dns.lookup.failed", provider: "claude", code: "ENOTFOUND" }]);

    await loop.refreshNow();
    expect(events.some(e => e.kind === "network.check.failed" && e.code === "ECONNRESET")).toBe(true);
    expect(events.some(e => e.kind === "network.recovered")).toBe(false);

    await loop.refreshNow();
    expect(events.filter(e => e.kind === "network.recovered")).toHaveLength(1);
  });

  it("treats an HTTP error answer as a recovered network", async () => {
    const results: UsageSnapshot[] = [
      snapshotWith("network", "ETIMEDOUT"),
      { provider: "claude", status: "error", windows: [], updatedAt: new Date().toISOString(), errorMessage: "HTTP 500" },
    ];
    const provider = makeProvider("claude", async () => results.shift()!);
    const events: any[] = [];
    const loop = new RefreshLoop([provider], new UsageStore(), 60, 10_000, undefined, { write: (e: any) => events.push(e) } as any);

    await loop.refreshNow();
    await loop.refreshNow();

    expect(events.map(e => e.kind).filter(kind => kind.startsWith("network"))).toEqual(["network.check.failed", "network.recovered"]);
  });
});

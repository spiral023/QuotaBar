import { UsageProvider, UsageSnapshot, errorSnapshot } from "../providers/types";
import { RateLimitError, toErrorMessage } from "../shared/errors";
import { log } from "../main/logging";
import { identityConflict, UsageStore } from "./usageStore";
import { computeLinearPace, toRateWindow, computeSafetyGap } from "./usagePace";
import { BurnRateTracker } from "./burnRateTracker";
import type { PricingEngine } from "../pricing/subscription-factor";
import type { DebugRecorder } from "../main/debugRecorder";
import { weeklyOnlyBudget, type WindowRatioTracker } from "./windowRatio";
import type { BonusResetTracker } from "./bonusReset";
import { snapshotEvent } from "../main/debugEvents";
import { computeBackoffMs } from "./backoff";
import { classifyFetchError, type FetchErrorClass } from "./fetchErrorClassifier";

type RefreshTrigger = "interval" | "manual" | "dashboard";
export type RefreshListener = (snapshots: UsageSnapshot[]) => void;

export class RefreshLoop {
  private readonly lifetime = new AbortController();
  private timer: NodeJS.Timeout | null = null;
  private idle?: () => boolean;
  private deferredTicks = 0;
  private lastAgentActivity = -Infinity;
  private inFlight: Promise<UsageSnapshot[]> | null = null;
  private readonly listeners = new Set<RefreshListener>();
  private readonly backoff = new Map<string, number>(); // provider.id → expiry timestamp (ms)
  private readonly skipLoggedUntil = new Map<string, number>(); // provider.id → backoff expiry that was already skip-logged
  private readonly burnRateTracker = new BurnRateTracker();
  private readonly consecutiveRateLimits = new Map<string, number>();
  private offline = false;
  private lastCostWindow: string | undefined;
  // Diagnose für anomale Rate-Limit-Bursts (siehe docs/archive/ANALYSIS.md): tickSeq zählt
  // jede refreshNow()-Ausführung, callSeq jeden tatsächlichen fetchWithTimeout-
  // Aufruf pro Provider. So lässt sich am nächsten Burst ablesen, ob mehrere
  // echte Ticks in kurzer Folge laufen (z. B. durch wiederholte "dashboard"/
  // "manual"-Trigger) oder ob ein einzelner Tick mehrfach loggt.
  private tickSeq = 0;
  private readonly callSeq = new Map<string, number>();

  constructor(
    private readonly providers: UsageProvider[],
    private readonly store: UsageStore,
    private intervalSeconds: number,
    private readonly timeoutMs: number,
    private readonly pricingEngine?: PricingEngine,
    private readonly recorder?: DebugRecorder,
    private readonly windowRatioTracker?: WindowRatioTracker,
    private readonly bonusTracker?: BonusResetTracker
  ) {}

  onRefresh(listener: RefreshListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Keep a single timer at the selected cadence. Returning from idle can
   * therefore restore normal polling by the very next scheduled tick. */
  configurePolling(seconds: number, idle?: () => boolean): void {
    const changed = seconds !== this.intervalSeconds;
    this.intervalSeconds = seconds;
    this.idle = idle;
    this.deferredTicks = 0;
    if (this.timer && changed) {
      clearInterval(this.timer);
      this.schedule();
    }
  }

  noteAgentActivity(): void {
    this.lastAgentActivity = Date.now();
    this.catchUpAfterIdle();
  }

  /** Resume only a postponed check. Start a new cadence to avoid a second
   * provider request if the next scheduled tick is just about to fire. */
  catchUpAfterIdle(): void {
    if (!this.timer || !this.deferredTicks) return;
    clearInterval(this.timer);
    this.schedule();
    void this.refreshNow("interval").catch(() => log.warn("Could not resume a deferred quota check"));
  }

  private canWait(): boolean {
    if (!this.idle || this.deferredTicks >= 2 || Date.now() - this.lastAgentActivity < 600_000) return false;
    // Keep the idle interval within the ten-minute freshness threshold.
    if ((this.deferredTicks + 2) * this.intervalSeconds > 600) return false;
    try { if (!this.idle()) return false; } catch { return false; }
    const horizon = Date.now() + Math.min(3 * this.intervalSeconds, 600) * 1000;
    return this.providers.every(provider => {
      const snap = this.store.get(provider.id);
      if (!snap || snap.status === "error" || snap.status === "stale") return false;
      return [...snap.windows, ...snap.scopedLimits ?? []].every(w => {
        const reset = Date.parse(w.resetsAt ?? "");
        return (w.usedPercent ?? 0) < 80 && (!Number.isFinite(reset) || reset > horizon);
      });
    });
  }

  private schedule(): void {
    this.timer = setInterval(() => {
      if (this.canWait()) this.deferredTicks++;
      else void this.refreshNow("interval");
    }, this.intervalSeconds * 1000);
  }

  start(): void {
    if (this.timer || this.lifetime.signal.aborted) return;
    this.schedule();
    void this.refreshNow("interval");
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Terminal shutdown cancels outstanding requests. stop() only pauses polling. */
  shutdown(): void {
    this.stop();
    this.lifetime.abort();
    this.listeners.clear();
  }

  async recomputeCost(notify = true): Promise<void> {
    if (!this.pricingEngine || this.lifetime.signal.aborted) return;
    const snapshots = this.store.getAll();
    for (const snapshot of snapshots) {
      if (snapshot.status !== "ok" && snapshot.status !== "stale") continue;
      const factor = await this.pricingEngine.calculateFactor(snapshot);
      if (this.lifetime.signal.aborted) return;
      snapshot.costFactor = factor;
      const win = snapshot.costFactor?.windowLabel;
      if (win) {
        if (this.lastCostWindow !== undefined && this.lastCostWindow !== win) {
          this.recorder?.write({ kind: "cost.window.changed", from: this.lastCostWindow, to: win, reason: "settings" });
          log.info(`cost window changed from ${this.lastCostWindow} to ${win}`);
        }
        this.lastCostWindow = win;
      }
    }
    // Publishing imported prices is not a new provider snapshot.
    if (notify) for (const listener of this.listeners) listener(this.store.getAll());
  }

  refreshNow(trigger: RefreshTrigger = "interval"): Promise<UsageSnapshot[]> {
    this.deferredTicks = 0;
    if (this.lifetime.signal.aborted) return Promise.resolve(this.store.getAll());
    // Publish the shared promise before any provider or listener can re-enter.
    this.inFlight ??= Promise.resolve().then(async () => {
      if (this.lifetime.signal.aborted) return this.store.getAll();
      const tick = ++this.tickSeq;
      const nowMs = Date.now();
      const active = this.providers.filter((p) => {
        const until = this.backoff.get(p.id);
        if (until === undefined || nowMs >= until) {
          this.skipLoggedUntil.delete(p.id);
          return true;
        }
        if (this.skipLoggedUntil.get(p.id) !== until) {
          const remainingSeconds = Math.ceil((until - nowMs) / 1000);
          log.debug(`${p.id} rate-limited, skipping refresh (${remainingSeconds}s remaining) [tick=${tick}]`);
          this.recorder?.write({ kind: "refresh.skipped", provider: p.id, reason: "rate-limited", remainingSeconds });
          this.skipLoggedUntil.set(p.id, until);
        }
        return false;
      });
      this.recorder?.write({ kind: "refresh.start", providers: active.map((p) => p.id), trigger, tick });
      const snapshots = await Promise.all(active.map((provider) => this.fetchWithTimeout(provider, tick)));
      if (this.lifetime.signal.aborted) return this.store.getAll();
      const now = new Date();
      for (const snapshot of snapshots) {
        const previous = this.store.get(snapshot.provider);
        if (snapshot.status === "not_authenticated" || previous?.status === "not_authenticated"
          || (previous && identityConflict(previous, snapshot))) {
          this.burnRateTracker.clearProvider(snapshot.provider);
          this.bonusTracker?.clearProvider(snapshot.provider);
          this.windowRatioTracker?.clearObservations(snapshot.provider);
        }
        for (const window of snapshot.windows) {
          if (window.name === "weekly" || window.name === "fiveHour") {
            window.pace = computeLinearPace(toRateWindow(window), now);
          }
          if (snapshot.status === "ok" && typeof window.usedPercent === "number" && window.resetsAt) {
            this.burnRateTracker.record(snapshot.provider, window.name, window.usedPercent, now, window.resetsAt);
            window.burnRatePctPerHour = this.burnRateTracker.getBurnRate(snapshot.provider, window.name);
          }
          if (window.pace && window.resetsAt) {
            window.safetyGapSeconds = computeSafetyGap(window.resetsAt, window.pace, now);
          }
        }
        if (snapshot.status === "ok") {
          const five = snapshot.windows.find((w) => w.name === "fiveHour");
          const weekly = snapshot.windows.find((w) => w.name === "weekly");
          // Das Weekly-Fenster allein genügt: Codex' größere Tarife liefern gar
          // kein 5h-Fenster mehr. Ohne 5h entfällt nur das Fenster-Verhältnis —
          // Weekly-Trend, Forecast und Bonus-Erkennung bleiben auswertbar.
          if (typeof weekly?.usedPercent === "number") {
            const fivePct = typeof five?.usedPercent === "number" ? five.usedPercent : null;
            if (this.windowRatioTracker) {
              if (fivePct !== null) {
                this.windowRatioTracker.record(snapshot.provider, {
                  fivePct,
                  weeklyPct: weekly.usedPercent,
                  fiveResetsAt: five?.resetsAt ?? null,
                  planType: snapshot.planType ?? null,
                  ts: now.toISOString(),
                });
                snapshot.windowBudget = this.windowRatioTracker.getBudget(snapshot.provider, snapshot.planType ?? null, weekly.usedPercent);
              } else {
                snapshot.windowBudget = weeklyOnlyBudget();
              }
            }
            if (this.bonusTracker) {
              this.bonusTracker.record(snapshot.provider, snapshot.planType ?? null, {
                usedPercent: weekly.usedPercent,
                resetsAt: weekly.resetsAt ?? null,
                fivePercent: fivePct,
                ts: now.toISOString(),
              });
              // Bonus nur anhängen, wenn ein belastbares Budget vorliegt (nicht im Lernmodus).
              // Ohne 5h-Fenster gibt es kein windowsPerWeek — dann bleibt der Bonus
              // ohne Fenster-Schätzung (estimateBonusWindows liefert 0).
              if (snapshot.windowBudget && !snapshot.windowBudget.learning) {
                const bonus = this.bonusTracker.getBonus(
                  snapshot.provider, snapshot.planType ?? null,
                  weekly.resetsAt ?? null, now.getTime(),
                  snapshot.windowBudget.weeklyOnly ? 0 : snapshot.windowBudget.windowsPerWeek,
                );
                if (bonus) snapshot.windowBudget.bonus = bonus;
              }
            }
          }
        }
        if (this.pricingEngine) {
          const factor = await this.pricingEngine.calculateFactor(snapshot);
          if (this.lifetime.signal.aborted) return this.store.getAll();
          snapshot.costFactor = factor;
          const win = snapshot.costFactor?.windowLabel;
          if (win) {
            if (this.lastCostWindow !== undefined && this.lastCostWindow !== win) {
              this.recorder?.write({ kind: "cost.window.changed", from: this.lastCostWindow, to: win, reason: "settings" });
              log.info(`cost window changed from ${this.lastCostWindow} to ${win}`);
            }
            this.lastCostWindow = win;
          }
        }
        this.recorder?.write(snapshotEvent(snapshot));
      }
      const merged = this.store.update(snapshots);
      for (const listener of this.listeners) listener(merged);
      return merged;
    }).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private async fetchWithTimeout(provider: UsageProvider, tick: number): Promise<UsageSnapshot> {
    const call = (this.callSeq.get(provider.id) ?? 0) + 1;
    this.callSeq.set(provider.id, call);
    const ctx = `tick=${tick} call=${call}`;
    try {
      const snapshot = await withTimeout(
        (signal) => provider.fetchUsage(signal),
        this.timeoutMs,
        `${provider.displayName} timed out`,
        this.lifetime.signal,
      );
      if (this.lifetime.signal.aborted) return snapshot;
      this.consecutiveRateLimits.delete(provider.id);
      if (snapshot.errorKind === "dns" || snapshot.errorKind === "network") {
        // The provider turned a transport failure into an error snapshot.
        this.markOffline(provider.id, { kind: snapshot.errorKind, code: snapshot.errorCode ?? "" });
      } else if (this.offline) {
        // Any answer from the server - even an HTTP error - means the network is back.
        this.offline = false;
        this.recorder?.write({ kind: "network.recovered" });
        log.info(`network recovered [${ctx}]`);
      }
      return snapshot;
    } catch (error) {
      if (this.lifetime.signal.aborted) return errorSnapshot(provider.id, "Refresh stopped");
      if (error instanceof RateLimitError) {
        const consecutive = (this.consecutiveRateLimits.get(provider.id) ?? 0) + 1;
        this.consecutiveRateLimits.set(provider.id, consecutive);
        const backoffMs = computeBackoffMs(error.retryAfterMs, consecutive);
        this.backoff.set(provider.id, Date.now() + backoffMs);
        this.skipLoggedUntil.delete(provider.id);
        const message = `${provider.id} rate-limited (#${consecutive}), backing off for ${Math.round(backoffMs / 1000)}s [${ctx}]`;
        if (consecutive === 1) log.warn(message);
        else log.debug(message);
        return { ...errorSnapshot(provider.id, toErrorMessage(error), "error"), retryAt: this.backoff.get(provider.id) };
      }
      const cls = classifyFetchError(error);
      this.markOffline(provider.id, cls);
      log.warn(`${provider.id} refresh failed: ${toErrorMessage(error)} [${ctx}]`);
      return errorSnapshot(provider.id, toErrorMessage(error), "error", cls);
    }
  }

  private markOffline(providerId: string, cls: FetchErrorClass): void {
    if (cls.kind === "dns") {
      this.offline = true;
      this.recorder?.write({ kind: "dns.lookup.failed", provider: providerId, code: cls.code });
    } else if (cls.kind === "network") {
      this.offline = true;
      this.recorder?.write({ kind: "network.check.failed", provider: providerId, code: cls.code });
    }
  }
}

/**
 * Races `operation` against a timeout. On timeout the operation's signal is
 * aborted, so its outstanding requests stop instead of running on in the
 * background and overlapping the next refresh cycle.
 */
async function withTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  message: string,
  shutdown: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, shutdown]);
  signal.throwIfAborted();
  const timeout = setTimeout(() => controller.abort(new Error(message)), timeoutMs);
  // Settle even if a provider ignores its signal. Late results cannot win the race.
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([operation(signal), cancelled]);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", onAbort);
  }
}

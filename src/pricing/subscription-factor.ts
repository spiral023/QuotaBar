import { getClaudeProjectsDirs, getCodexConfigPaths, getCodexSessionsDirs } from "../config/paths";
import type { CostWindow, Settings } from "../config/settings";
import type { CostFactorResult, UsageSnapshot } from "../providers/types";
import { calculateCodexUsageCost, readCodexSpeedTierFromPaths } from "./codex-cost-calculator";
import { readCodexTokensForPeriod } from "./codex-log-reader";
import { calculateCostFromTokens } from "./cost-calculator";
import { sharedFxFetcher } from "./fx-fetcher";
import { aggregateClaudeEntries, readClaudeUsageEntriesForPeriod } from "./jsonl-reader";
import { LiteLLMFetcher } from "./litellm-fetcher";
import { HistoricalPricingResolver, resolveUsagePrices } from "./historical-pricing-resolver";
import { periodSubCostUSD } from "./plan-cost";
import { log } from "../main/logging";
import type { UsageWindow, WindowRequest } from "../portable/usageWindow";

type ReadWindow = (request: WindowRequest) => Promise<UsageWindow | undefined>;

export class PricingEngine {
  private readonly fetcher: LiteLLMFetcher;
  private readonly pricingResolver: HistoricalPricingResolver;
  private readonly readWindow?: ReadWindow;

  constructor(
    private readonly settings: Settings,
    private readonly claudeProjectsDir?: string | string[],
    private readonly codexSessionsDir?: string | string[],
    private readonly codexConfigPath?: string | string[],
    // Optional: liefert in der Produktion immer die aktuellen Disk-Settings (z. B. nach
    // Laufzeit-Änderung des costWindow). Ohne Provider — etwa in Tests — verwendet die
    // Engine die im Konstruktor injizierten Settings, bleibt also eine reine Funktion
    // ihrer Eingaben.
    private readonly settingsProvider?: () => Promise<Settings>,
    options?: { pricingResolver?: HistoricalPricingResolver; readWindow?: ReadWindow },
  ) {
    this.fetcher = new LiteLLMFetcher(settings.pricingOfflineMode);
    this.pricingResolver = options?.pricingResolver ?? new HistoricalPricingResolver(this.fetcher);
    this.readWindow = options?.readWindow;
  }

  private async resolveSettings(): Promise<Settings> {
    return this.settingsProvider ? await this.settingsProvider() : this.settings;
  }

  async calculateFactor(snapshot: UsageSnapshot): Promise<CostFactorResult | undefined> {
    if (snapshot.status === "error" || snapshot.status === "not_authenticated") return undefined;
    try {
      if (this.readWindow && (snapshot.provider === "codex" || snapshot.provider === "claude")) {
        return await this.storedFactor(snapshot.provider, this.readWindow);
      }
      switch (snapshot.provider) {
        case "claude": return await this.calculateClaudeFactor(snapshot);
        case "codex": return await this.calculateCodexFactor();
        default: return undefined;
      }
    } catch (error) {
      log.warn(`Cost factor calculation failed for ${snapshot.provider}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  private async storedFactor(provider: "claude" | "codex", read: ReadWindow): Promise<CostFactorResult | undefined> {
    const { plans, costWindow } = await this.resolveSettings();
    const window = resolveBillingWindow(costWindow);
    const usage = await read({ provider, since: window.start.toISOString(), until: window.end.toISOString() });
    if (!usage) return;
    const { apiCostUSD, tokenUsage, first, missingPricingModels } = usage;
    const { subscriptionCostUSD, windowDays } = await subscriptionForWindow(plans, provider, window,
      first ? [{ timestamp: first }] : []);
    const incomplete = missingPricingModels.length > 0;
    const factor = first && !incomplete && subscriptionCostUSD > 0 ? apiCostUSD / subscriptionCostUSD : null;
    return {
      apiCostUSD, tokenUsage, subscriptionCostUSD, windowDays, factor,
      windowLabel: costWindow, calculationMode: window.calculationMode,
      isEstimate: !first || incomplete,
      label: first ? formatLabel(apiCostUSD, factor, incomplete) : "No logs available",
      ...(incomplete ? { missingPricingModels } : {}),
    };
  }

  private async calculateClaudeFactor(snapshot: UsageSnapshot): Promise<CostFactorResult> {
    const currentSettings = await this.resolveSettings();
    const window = resolveBillingWindow(currentSettings.costWindow);
    const entries = await readClaudeUsageEntriesForPeriod(
      this.claudeProjectsDir ?? getClaudeProjectsDirs({ claudeRoots: currentSettings.claudeRoots ?? [] }),
      window.start, window.end,
    );
    const tokens = aggregateClaudeEntries(entries);

    let apiCostUSD = 0;
    // Ein Durchlauf trennt Einträge mit vorberechneten Kosten von solchen ohne
    // und summiert die bekannten Kosten — ersetzt den separaten filter+reduce.
    const entriesWithoutCost: typeof entries = [];
    for (const entry of entries) {
      if (entry.costUSD !== undefined) apiCostUSD += entry.costUSD;
      else if (entry.inputTokens || entry.outputTokens || entry.cacheReadTokens || entry.cacheCreationTokens) {
        entriesWithoutCost.push(entry);
      }
    }
    const { rates, missing } = await resolveUsagePrices(entriesWithoutCost, this.pricingResolver, entry =>
      entry.model && entry.model !== "unknown" ? entry.model : snapshot.model ?? "claude-sonnet-4-5");
    for (const [index, entry] of entriesWithoutCost.entries()) {
      const pricing = rates[index];
      if (!pricing) continue;
      apiCostUSD += calculateCostFromTokens(
        {
          model: entry.model, timestamp: entry.timestamp,
          input_tokens: entry.inputTokens,
          output_tokens: entry.outputTokens,
          cache_creation_input_tokens: entry.cacheCreationTokens,
          cache_creation_1h_input_tokens: entry.cacheCreation1hTokens,
          speed: entry.speed,
          cache_read_input_tokens: entry.cacheReadTokens,
        },
        pricing,
      );
    }

    const { subscriptionCostUSD, windowDays } = await subscriptionForWindow(currentSettings.plans, "claude", window, entries);
    const incomplete = missing.length > 0;
    const factor = !incomplete && entries.length > 0 && subscriptionCostUSD > 0 ? apiCostUSD / subscriptionCostUSD : null;
    return {
      apiCostUSD,
      subscriptionCostUSD,
      factor,
      isEstimate: incomplete,
      windowLabel: currentSettings.costWindow,
      windowDays,
      calculationMode: window.calculationMode,
      label: entries.length === 0 ? "No logs available" : formatLabel(apiCostUSD, factor, incomplete),
      missingPricingModels: incomplete ? missing : undefined,
      tokenUsage: {
        inputTokens: tokens.inputTokens,
        outputTokens: tokens.outputTokens,
        cacheCreationTokens: tokens.cacheCreationTokens,
        cacheReadTokens: tokens.cacheReadTokens,
        totalTokens: tokens.inputTokens + tokens.outputTokens + tokens.cacheCreationTokens + tokens.cacheReadTokens,
        models: tokens.modelNames,
      },
    };
  }

  private async calculateCodexFactor(): Promise<CostFactorResult> {
    const currentSettings = await this.resolveSettings();
    const window = resolveBillingWindow(currentSettings.costWindow);
    const events = await readCodexTokensForPeriod(
      this.codexSessionsDir ?? getCodexSessionsDirs({ codexHomes: currentSettings.codexHomes ?? [] }),
      window.start, window.end,
    );
    const { subscriptionCostUSD, windowDays } = await subscriptionForWindow(currentSettings.plans, "codex", window, events);
    if (events.length === 0) {
      return {
        apiCostUSD: 0,
        subscriptionCostUSD,
        factor: null,
        isEstimate: true,
        windowLabel: currentSettings.costWindow,
        windowDays,
        calculationMode: window.calculationMode,
        label: "No logs available",
      };
    }
    const configPaths = this.codexConfigPath ?? getCodexConfigPaths({ codexHomes: currentSettings.codexHomes ?? [] });
    const paths = Array.isArray(configPaths) ? configPaths : [configPaths];
    const speedTier = paths.length === 1 ? await readCodexSpeedTierFromPaths(paths) : "standard";
    const { apiCostUSD, missingPricingModels } = await calculateCodexUsageCost(events, this.pricingResolver, speedTier);
    const incomplete = missingPricingModels.length > 0;
    const factor = !incomplete && subscriptionCostUSD > 0 ? apiCostUSD / subscriptionCostUSD : null;

    let inputTokens = 0, cacheReadTokens = 0, cacheCreationTokens = 0, outputTokens = 0, totalTokens = 0;
    const modelSet = new Set<string>();
    for (const e of events) {
      inputTokens += e.inputTokens;
      cacheReadTokens += e.cachedInputTokens;
      cacheCreationTokens += e.cacheCreationTokens ?? 0;
      outputTokens += e.outputTokens;
      totalTokens += e.totalTokens;
      if (e.model) modelSet.add(e.model);
    }

    return {
      apiCostUSD,
      subscriptionCostUSD,
      factor,
      isEstimate: incomplete,
      windowLabel: currentSettings.costWindow,
      windowDays,
      calculationMode: window.calculationMode,
      label: formatLabel(apiCostUSD, factor, incomplete),
      missingPricingModels: missingPricingModels.length > 0 ? missingPricingModels : undefined,
      tokenUsage: {
        inputTokens: Math.max(0, inputTokens - cacheReadTokens - cacheCreationTokens),
        outputTokens,
        cacheCreationTokens,
        cacheReadTokens,
        totalTokens,
        models: Array.from(modelSet),
      },
    };
  }

}

const DAY_MS = 86_400_000;

interface BillingWindow {
  start: Date;
  end: Date;
  days: number;
  calculationMode: "fixed" | "actual-span";
}

function resolveBillingWindow(costWindow: CostWindow): BillingWindow {
  const end = new Date(Date.now());
  if (costWindow === "all") return { start: new Date(0), end, days: 0, calculationMode: "actual-span" };
  const days = costWindow === "7d" ? 7 : 30;
  return { start: new Date(end.getTime() - days * DAY_MS), end, days, calculationMode: "fixed" };
}

async function subscriptionForWindow(
  plans: Settings["plans"], provider: "claude" | "codex", window: BillingWindow, entries: readonly { timestamp: string }[],
): Promise<{ subscriptionCostUSD: number; windowDays: number }> {
  const startMs = window.calculationMode === "fixed" ? window.start.getTime() : earliestTimestampMs(entries.map(e => e.timestamp));
  if (startMs === undefined) return { subscriptionCostUSD: 0, windowDays: 0 };
  const endMs = window.end.getTime();
  const sinceDay = localDayKey(startMs);
  const untilDay = localDayKey(endMs);
  if (plans.some(p => p.provider === provider && p.currency === "EUR")) await sharedFxFetcher.ensureRange(sinceDay, untilDay);
  return {
    subscriptionCostUSD: periodSubCostUSD(plans, provider, sinceDay, untilDay, sharedFxFetcher.lookup(), { startMs, endMs }),
    windowDays: window.days || Math.max(1, Math.ceil((endMs - startMs) / DAY_MS)),
  };
}

/**
 * Earliest valid timestamp in epoch ms, or undefined when none parses.
 * A loop instead of `Math.min(...values)`: spreading 100k+ log entries into
 * call arguments overflows the V8 stack with a RangeError.
 */
export function earliestTimestampMs(timestamps: readonly string[]): number | undefined {
  let earliest: number | undefined;
  for (const timestamp of timestamps) {
    const ms = new Date(timestamp).getTime();
    if (Number.isNaN(ms)) continue;
    if (earliest === undefined || ms < earliest) earliest = ms;
  }
  return earliest;
}

function formatLabel(apiCostUSD: number, factor: number | null, incomplete: boolean): string {
  if (incomplete) return apiCostUSD > 0 ? `$${apiCostUSD.toFixed(2)} · Partial pricing` : "Pricing unavailable";
  if (apiCostUSD === 0) return "$0.00";
  if (factor === null) return "No plan configured";
  return `${factor.toFixed(1)}× plan`;
}

function localDayKey(ms: number): string {
  const d = new Date(ms); const p = (v: number) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

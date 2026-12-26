import type { PortableUsageEvent } from "../portable/types";
import type { PortableUsageStore } from "../portable/usageStore";
import { makeFxLookup } from "../pricing/fx-fetcher";
import { periodSubCostUSD } from "../pricing/plan-cost";
import { generateUsageReport } from "../reports/reportService";
import { basenameAnySeparator } from "../shared/projectName";
import { zonedDayKey } from "../shared/zonedDate";
import { buildSparkline7d, buildTopModels, computeAvgSessionMinutes, localDayKey, type AnalyticsSummary } from "./analyticsSummary";
import type { AnalyticsSummaryTaskInput } from "./analyticsWorker";

export async function buildPortableSummary(
  input: AnalyticsSummaryTaskInput,
  store: PortableUsageStore, events?: PortableUsageEvent[],
): Promise<AnalyticsSummary> {
  const rawUsageEvents = events ?? await store.read(input.usageRange ?? {
    since: new Date(input.periodStartMs).toISOString(),
    until: new Date(input.periodEndMs).toISOString(),
  });
  const usageEvents = rawUsageEvents.filter((event) => {
    const occurredAt = Date.parse(event.occurredAt);
    return occurredAt >= input.periodStartMs && occurredAt <= input.periodEndMs;
  });
  const [claudeReport, codexReport] = await Promise.all([
    generateUsageReport(
      { type: "daily", provider: "claude", since: input.since, until: input.until, order: "asc", breakdown: true },
      { usageEvents },
    ),
    generateUsageReport(
      { type: "daily", provider: "codex", since: input.since, until: input.until, order: "asc", breakdown: true },
      { usageEvents },
    ),
  ]);
  const days = new Set<string>();
  const claudeEntries = [];
  for (const event of usageEvents) {
    if (event.source === "legacy-reconciliation") continue;
    const day = localDayKey(event.occurredAt);
    if (day < input.since || (input.until && day > input.until)) continue;
    days.add(input.timeZone ? zonedDayKey(new Date(event.occurredAt), input.timeZone) : day);
    if (event.provider === "claude") {
      claudeEntries.push({ timestamp: event.occurredAt, session: event.sessionKey,
        project: basenameAnySeparator(event.projectName) ?? "Unknown project" });
    }
  }
  const activeDays = days.size;
  const sparkline7d = buildSparkline7d(claudeReport.rows, codexReport.rows);
  const topModels = buildTopModels(claudeReport.rows, codexReport.rows, 5);
  const avgSessionMinutes = computeAvgSessionMinutes(claudeEntries);
  const claudeCost = claudeReport.totals.costUSD;
  const codexCost = codexReport.totals.costUSD;
  const fx = makeFxLookup(input.eurUsdRates ?? {}, input.fxEstimated ?? false);
  const untilDay = input.until ?? localDayKey(new Date(input.periodEndMs).toISOString());
  const interval = { startMs: input.periodStartMs, endMs: input.periodEndMs };
  const claudePeriodSub = periodSubCostUSD(input.settings.plans, "claude", input.since, untilDay, fx, interval);
  const codexPeriodSub = periodSubCostUSD(input.settings.plans, "codex", input.since, untilDay, fx, interval);
  const combinedPeriodSub = claudePeriodSub + codexPeriodSub;
  let windowDays = input.windowDays;
  if (windowDays === 0) {
    const buckets = [...claudeReport.rows, ...codexReport.rows].map((row) => row.bucket).sort();
    const nowMs = input.periodEndMs;
    windowDays = buckets.length > 0
      ? Math.ceil((nowMs - new Date(buckets[0]).getTime()) / (24 * 3600 * 1000)) + 1
      : 30;
  }
  return {
    ...priceCoverage(claudeReport.rows, codexReport.rows),
    apiCostUSD: { claude: claudeCost, codex: codexCost, total: claudeCost + codexCost },
    subscriptionCostUSD: { claude: claudePeriodSub, codex: codexPeriodSub, total: combinedPeriodSub },
    roiFactor: {
      claude: claudePeriodSub > 0 ? claudeCost / claudePeriodSub : 0,
      codex: codexPeriodSub > 0 ? codexCost / codexPeriodSub : 0,
      combined: combinedPeriodSub > 0 ? (claudeCost + codexCost) / combinedPeriodSub : 0,
    },
    activeDays,
    avgSessionMinutes,
    cacheHitRate: input.cacheHitRate,
    sparkline7d,
    topModels,
    windowDays,
  };
}

export function priceCoverage(claudeRows: { partialPricing?: boolean }[], codexRows: { partialPricing?: boolean }[]) {
  const claude = claudeRows.some(row => row.partialPricing);
  const codex = codexRows.some(row => row.partialPricing);
  return claude || codex ? { partialPricing: { claude, codex, all: true } } : {};
}

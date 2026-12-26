import { parentPort } from "node:worker_threads";
import { getPortableQuotaDir } from "../config/paths";
import { defaultSettings, type Settings } from "../config/settings";
import { toClaudeEntries, toCodexEvents } from "../portable/eventAdapters";
import { readQuotaSnapshots } from "../portable/quotaStore";
import type { PortableUsageEvent } from "../portable/types";
import { getSharedUsageStore, PortableUsageStore } from "../portable/usageStore";
import { makeFxLookup } from "../pricing/fx-fetcher";
import { dailySubCostUSD, periodSubCostUSD, planChangePoints, type PlanChangePoint } from "../pricing/plan-cost";
import { generateUsageReport } from "../reports/reportService";
import { exportQuery, groupProjectRows, type ExportRequest } from "../reports/exportReport";
import type { BackfillDayRecord, ReportResult } from "../reports/types";
import { isIgnoredModel, normalizeModelName } from "../shared/modelNames";
import { nextDateKey, zonedDayKey, zonedMidnightMs } from "../shared/zonedDate";
import type { UsagePace } from "../usage/usagePace";
import {
  buildCurrentWindowUsage,
  type CurrentWindowObservation,
  type CurrentWindowUsage,
} from "../usage/windowBudgetRollup";
import {
  buildFiveHourPressure,
  buildWindowHistory,
  type HistoryObservation,
  type PressureDist,
  type WindowHistoryEntry,
} from "../usage/windowHistory";
import { isFiveHourResetConfirmedByDrop } from "../usage/weeklyTransition";
import { buildActivityMetrics } from "./analyticsActivity";
import {
  aggregateSessionDurationBuckets,
  buildCostEfficiency,
  buildDailyBuckets,
  buildSessionDurationBuckets,
  buildSparkline7d, buildTopModels, topModelsForFilters,
  buildTotalTokens,
  buildWeeklySummary,
  computeActiveHours,
  computeAvgSessionMinutes,
  localDayKey,
  type ActivityEntry,
  type AnalyticsData,
  type AnalyticsSummary,
  type ProviderTriple,
} from "./analyticsSummary";
import type { SnapshotEvent } from "./debugEvents";
import { buildModelsData, type ModelsData } from "./modelsData";
import { buildWeeklyProfile, computeWeeklyForecast, type WeeklyForecastResult } from "./weeklyForecast";
import {
  insertBreaks,
  withBudgetMarkers,
  type WeeklySeriesRequest,
  type WindowBudgetSeries,
} from "./windowBudgetSeries";

export interface AnalyticsWorkerSettings {
  plans: Settings["plans"];
  pricingOfflineMode: boolean;
  minModelTokenSharePct: number;
}

interface AnalyticsBaseInput {
  periodStartMs: number;
  windowDays: number;
  since: string;
  until?: string;
  settings: AnalyticsWorkerSettings;
  cacheHitRate: { claude: number; codex: number };
  eurUsdRates?: Record<string, number>;
  fxEstimated?: boolean;
  nowMs: number;
  periodEndMs?: number;
  timeZone?: string;
  usageRange?: PortableRange;
  quotaRange?: PortableRange;
}

interface AnalyticsGetTaskInput extends AnalyticsBaseInput {
  task: "get";
}

export interface AnalyticsSummaryTaskInput extends Omit<AnalyticsBaseInput, "nowMs"> {
  task: "summary";
  periodEndMs: number;
  nowMs?: number;
}

type AnalyticsTaskInput = AnalyticsGetTaskInput | AnalyticsSummaryTaskInput;

export interface AnalyticsWorkerDependencies {
  usageEvents?: PortableUsageEvent[];
  usageStore?: PortableUsageStore;
  readClaudeEntries?: (...args: never[]) => Promise<unknown[]>;
  readCodexEvents?: (...args: never[]) => Promise<unknown[]>;
  readQuotaSnapshots?: typeof readQuotaSnapshots;
}

interface PortableRange { since: string; until: string }

interface ModelsTaskInput {
  task: "models";
  timeZone?: string;
  settings: AnalyticsWorkerSettings;
  usageRange?: PortableRange;
}

export interface WindowBudgetProviderInput {
  provider: "claude" | "codex";
  weeklyUsedPercent: number;
  weeklyResetsAt: string | null;
  windowsPerWeek: number | null;
  burnRatePctPerHour: number | null;
  pace: UsagePace | null;
  planType: string | null;
}

interface WindowBudgetTaskInput {
  task: "windowBudget";
  nowMs: number;
  providers: WindowBudgetProviderInput[];
  usageRange?: PortableRange;
  quotaRange?: PortableRange;
}

export interface WindowBudgetProviderData {
  series: WindowBudgetSeries;
  forecast: WeeklyForecastResult;
  hasSeriesData: boolean;
  currentUsage: CurrentWindowUsage | null;
}

export interface WindowBudgetData {
  perProvider: Record<string, WindowBudgetProviderData>;
}

interface WindowHistoryTaskInput {
  task: "windowHistory";
  nowMs: number;
  quotaRange?: PortableRange;
}

interface PrewarmTaskInput { task: "prewarm"; usageRange: PortableRange; quotaRange: PortableRange }

export interface WindowHistoryData {
  entries: WindowHistoryEntry[];
}

type ProjectExportTask = { task: "projectExport"; query: ExportRequest };
export type WorkerInput = ProjectExportTask | AnalyticsTaskInput | ModelsTaskInput | WindowBudgetTaskInput | WindowHistoryTaskInput | PrewarmTaskInput;

// Must be the same instance the report layer falls back to, so the worker keeps
// one partition cache instead of two.
const sharedUsageStore = getSharedUsageStore();

function getUsageStore(deps: AnalyticsWorkerDependencies): PortableUsageStore {
  return deps.usageStore ?? sharedUsageStore;
}

function reportSettings(settings: AnalyticsWorkerSettings): Settings {
  return { ...defaultSettings, ...settings };
}

// Kombiniert die 5h-Druckverteilung beider Anbieter für die "all"-Sicht: die
// Fenster sind anbieterspezifisch (eigene Resets), daher werden die Bucket-
// Zähler aufaddiert; `worst` ist die höhere Spitzen-Auslastung der beiden.
function combinePressure(a: PressureDist, b: PressureDist): PressureDist {
  return {
    buckets: {
      crit: a.buckets.crit + b.buckets.crit,
      high: a.buckets.high + b.buckets.high,
      mid:  a.buckets.mid  + b.buckets.mid,
      low:  a.buckets.low  + b.buckets.low,
      min:  a.buckets.min  + b.buckets.min,
    },
    total:    a.total + b.total,
    hotCount: a.hotCount + b.hotCount,
    ...(a.uncertainGaps || b.uncertainGaps ? { uncertainGaps: (a.uncertainGaps ?? 0) + (b.uncertainGaps ?? 0) } : {}),
    worst:    (a.worst?.pct ?? 0) >= (b.worst?.pct ?? 0) ? a.worst : b.worst,
  };
}

export type WorkerResult<T extends WorkerInput> =
  T extends ProjectExportTask ? ReportResult :
  T extends { task: "summary" } ? AnalyticsSummary :
  T extends { task: "get" } ? AnalyticsData :
  T extends { task: "models" } ? ModelsData :
  T extends { task: "windowBudget" } ? WindowBudgetData :
  T extends { task: "windowHistory" } ? WindowHistoryData : { prewarmed: true };

export function runAnalyticsTask<T extends WorkerInput>(input: T, deps?: AnalyticsWorkerDependencies): Promise<WorkerResult<T>>;
export async function runAnalyticsTask(
  input: WorkerInput,
  deps: AnalyticsWorkerDependencies = {},
): Promise<ReportResult | AnalyticsSummary | AnalyticsData | ModelsData | WindowBudgetData | WindowHistoryData | { prewarmed: true }> {
  if (input.task === "projectExport") {
    if (input.query.view !== "projects" || input.query.projectLabel !== undefined) {
      throw new Error("Project filters require the dashboard catalog");
    }
    const report = await generateUsageReport({ ...exportQuery(input.query), source: "portable" }, {
      usageStore: getUsageStore(deps), usageEvents: deps.usageEvents,
      settings: { ...defaultSettings, pricingOfflineMode: true },
    });
    return { ...report, rows: groupProjectRows(report.rows) };
  }
  if (input.task === "prewarm") {
    await Promise.all([
      getUsageStore(deps).read(input.usageRange),
      (deps.readQuotaSnapshots ?? readQuotaSnapshots)(getPortableQuotaDir(), input.quotaRange),
    ]);
    return { prewarmed: true };
  }
  if (input.task === "models") {
    return buildModelsData({ settings: reportSettings(input.settings), usageStore: getUsageStore(deps), usageEvents: deps.usageEvents, usageRange: input.usageRange, timeZone: input.timeZone });
  }
  if (input.task === "windowBudget") {
    return buildWindowBudgetData(input, deps);
  }
  if (input.task === "windowHistory") {
    const snapshots = await (deps.readQuotaSnapshots ?? readQuotaSnapshots)(getPortableQuotaDir(), input.quotaRange ?? {
      since: new Date(input.nowMs - 365 * 24 * 3600 * 1000).toISOString(),
      until: new Date(input.nowMs).toISOString(),
    });
    const observations = quotaSnapshotsToHistoryObservations(snapshots);
    return { entries: buildWindowHistory(observations, input.nowMs) };
  }

  if (input.task === "summary") {
    return buildPortableSummary(input, deps);
  }

  const usageUntilMs = input.periodEndMs ?? (input.until
    ? Date.parse(`${input.until}T23:59:59.999Z`)
    : input.nowMs);
  const rawUsageEvents = deps.usageEvents ?? await getUsageStore(deps).read(input.usageRange ?? {
    since: new Date(input.periodStartMs).toISOString(),
    until: new Date(usageUntilMs).toISOString(),
  });
  const rangedUsageEvents = rawUsageEvents.filter((event) => {
    const occurredAt = Date.parse(event.occurredAt);
    if (occurredAt < input.periodStartMs || occurredAt > usageUntilMs) return false;
    return true;
  }).filter((event) => !isIgnoredModel(event.model))
    .map((event) => ({ ...event, model: normalizeModelName(event.model) }));
  const activityUsageEvents = rangedUsageEvents.filter((event) => event.source !== "legacy-reconciliation");
  const claudeEntriesAll = toClaudeEntries(activityUsageEvents);
  const codexEventsAll = toCodexEvents(activityUsageEvents);

  // The exact instant range above is authoritative. A second host-local day
  // filter would incorrectly drop late-evening events from another timezone.
  const claudeEntries = claudeEntriesAll;
  const codexEvents = codexEventsAll;

  const [claudeReport, codexReport] = await Promise.all([
    generateUsageReport(
      { type: "daily", provider: "claude", since: input.since, until: input.until, timezone: input.timeZone, order: "asc", breakdown: true },
      { settings: reportSettings(input.settings), usageEvents: rangedUsageEvents },
    ),
    generateUsageReport(
      { type: "daily", provider: "codex", since: input.since, until: input.until, timezone: input.timeZone, order: "asc", breakdown: true },
      { settings: reportSettings(input.settings), usageEvents: rangedUsageEvents },
    ),
  ]);

  const activeDays        = activityDayCount([...claudeEntries, ...codexEvents], input.timeZone);
  const sparkline7d       = buildSparkline7d(claudeReport.rows, codexReport.rows);
  const topModels         = topModelsForFilters(claudeReport.rows, codexReport.rows, 5);
  const avgSessionMinutes = computeAvgSessionMinutes(claudeEntries);
  const { cacheHitRate }  = input;

  // When windowDays === 0 (sentinel for "all time"), derive span from actual data
  let windowDays = input.windowDays;
  if (windowDays === 0) {
    const buckets = [...claudeReport.rows, ...codexReport.rows].map(r => r.bucket).sort();
    windowDays = buckets.length > 0
      ? Math.ceil((input.nowMs - new Date(buckets[0]).getTime()) / (24 * 3600 * 1000)) + 1
      : 30;
  }

  const claudeCost = claudeReport.totals.costUSD;
  const codexCost  = codexReport.totals.costUSD;

  // Real plan-based subscription costs (time-varying), summed over the period.
  const fx = makeFxLookup(input.eurUsdRates ?? {}, input.fxEstimated ?? false);
  const untilDay = input.until ?? localDayKey(new Date(input.periodEndMs ?? input.nowMs).toISOString());
  const nextDay = nextDateKey(untilDay);
  const nextMidnight = input.timeZone ? zonedMidnightMs(nextDay, input.timeZone) : Date.parse(`${nextDay}T00:00:00`);
  // Calendar reports store an inclusive last millisecond. Bill through the following midnight.
  const interval = { startMs: input.periodStartMs, endMs: usageUntilMs === nextMidnight - 1 ? nextMidnight : usageUntilMs };
  const dailyBuckets = buildDailyBuckets(claudeReport.rows, codexReport.rows, input.since, untilDay);
  let claudePeriodSub = 0, codexPeriodSub = 0;
  for (const b of dailyBuckets) {
    b.claudeSubUSD = dailySubCostUSD(input.settings.plans, "claude", b.date, fx, interval, input.timeZone);
    b.codexSubUSD = dailySubCostUSD(input.settings.plans, "codex", b.date, fx, interval, input.timeZone);
    claudePeriodSub += b.claudeSubUSD;
    codexPeriodSub += b.codexSubUSD;
  }
  const combinedPeriodSub = claudePeriodSub + codexPeriodSub;

  const roiFactor = {
    claude:   claudePeriodSub  > 0 ? claudeCost  / claudePeriodSub  : 0,
    codex:    codexPeriodSub   > 0 ? codexCost   / codexPeriodSub   : 0,
    combined: combinedPeriodSub > 0 ? (claudeCost + codexCost) / combinedPeriodSub : 0,
  };

  const planChanges: PlanChangePoint[] = [
    ...planChangePoints(input.settings.plans, "claude", input.since, untilDay),
    ...planChangePoints(input.settings.plans, "codex",  input.since, untilDay),
  ];
  const totalTokens       = buildTotalTokens(claudeReport.rows, codexReport.rows);

  // Provider-neutrale Aktivitäts-Sichten. Bei "all" werden beide Anbieter
  // gemerged — `project` wird provider-präfixiert, damit gleiche (project,
  // session)-Paare nicht kollidieren, und computeActiveHours die überlappenden
  // Zeitblöcke korrekt zusammenfasst (statt die Stunden zu addieren).
  const claudeActivity: ActivityEntry[] = claudeEntries.map(e => ({
    timestamp: e.timestamp, project: `claude\0${e.project}`, session: e.session, outputTokens: e.outputTokens ?? 0,
  }));
  const codexActivity: ActivityEntry[] = codexEvents.map(e => ({
    timestamp: e.timestamp, project: `codex\0${e.directory}`, session: e.session, outputTokens: e.outputTokens ?? 0,
  }));
  const allActivity = [...claudeActivity, ...codexActivity];

  const byProvider = <T>(claudeVal: T, codexVal: T, allVal: T): ProviderTriple<T> =>
    ({ claude: claudeVal, codex: codexVal, all: allVal });

  const { sessionStats, hourHeatmap, hoursByDay, weekdayDistribution, topActiveDays } = buildActivityMetrics(
    claudeActivity, codexActivity, activeDays, claudeReport.rows, codexReport.rows,
  );
  const dailySessionDurationBuckets = buildSessionDurationBuckets(
    claudeActivity,
    codexActivity,
    allActivity,
    input.since,
    untilDay,
  );
  const sessionDurationBuckets = {
    daily: dailySessionDurationBuckets,
    weekly: aggregateSessionDurationBuckets(dailySessionDurationBuckets, "weekly"),
    monthly: aggregateSessionDurationBuckets(dailySessionDurationBuckets, "monthly"),
  };
  const sinceMs = input.periodStartMs;
  const untilMs = input.periodEndMs ?? input.nowMs;
  const quotaSnapshots = await (deps.readQuotaSnapshots ?? readQuotaSnapshots)(getPortableQuotaDir(), input.quotaRange ?? {
    since: new Date(input.periodStartMs).toISOString(),
    until: new Date(untilMs).toISOString(),
  });
  const pressureObs = quotaSnapshotsToHistoryObservations(quotaSnapshots);
  const claudePressure = buildFiveHourPressure(pressureObs, sinceMs, untilMs, "claude");
  const codexPressure  = buildFiveHourPressure(pressureObs, sinceMs, untilMs, "codex");
  const fiveHourPressure = byProvider(claudePressure, codexPressure, combinePressure(claudePressure, codexPressure));

  const weeklySummary     = buildWeeklySummary(claudeReport.rows, codexReport.rows, claudeEntries, codexEvents);

  const claudeActiveHours = computeActiveHours(claudeActivity);
  const codexActiveHours  = computeActiveHours(codexActivity);
  const allActiveHours    = computeActiveHours(allActivity);
  const costEfficiency = byProvider(
    buildCostEfficiency(claudeCost, totalTokens.claude.output, claudeActiveHours, claudePeriodSub,
      sessionStats.claude.count, totalTokens.claude.input + totalTokens.claude.output),
    buildCostEfficiency(codexCost, totalTokens.codex.output, codexActiveHours, codexPeriodSub,
      sessionStats.codex.count, totalTokens.codex.input + totalTokens.codex.output),
    buildCostEfficiency(claudeCost + codexCost,
      totalTokens.claude.output + totalTokens.codex.output, allActiveHours, claudePeriodSub + codexPeriodSub,
      sessionStats.all.count,
      totalTokens.claude.input + totalTokens.claude.output + totalTokens.codex.input + totalTokens.codex.output),
  );

  const result: AnalyticsData = {
    ...priceCoverage(claudeReport.rows, codexReport.rows),
    apiCostUSD:          { claude: claudeCost, codex: codexCost, total: claudeCost + codexCost },
    subscriptionCostUSD: { claude: claudePeriodSub, codex: codexPeriodSub, total: combinedPeriodSub },
    roiFactor,
    activeDays, avgSessionMinutes, cacheHitRate, sparkline7d, topModels,
    windowDays,
    dailyBuckets, sessionDurationBuckets, sessionStats, totalTokens,
    hourHeatmap, hoursByDay, weekdayDistribution, topActiveDays, fiveHourPressure, weeklySummary, costEfficiency,
    planChanges,
  };
  return result;
}

async function buildPortableSummary(
  input: AnalyticsSummaryTaskInput,
  deps: AnalyticsWorkerDependencies,
): Promise<AnalyticsSummary> {
  const rawUsageEvents = deps.usageEvents ?? await getUsageStore(deps).read(input.usageRange ?? {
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
      { settings: reportSettings(input.settings), usageEvents },
    ),
    generateUsageReport(
      { type: "daily", provider: "codex", since: input.since, until: input.until, order: "asc", breakdown: true },
      { settings: reportSettings(input.settings), usageEvents },
    ),
  ]);
  const activityUsageEvents = usageEvents.filter((event) => event.source !== "legacy-reconciliation");
  const claudeEntries = toClaudeEntries(activityUsageEvents).filter((entry) => entryWithinSummaryRange(entry, input));
  const codexEvents = toCodexEvents(activityUsageEvents).filter((event) => entryWithinSummaryRange(event, input));
  const activeDays = activityDayCount([...claudeEntries, ...codexEvents], input.timeZone);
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

function priceCoverage(claudeRows: { partialPricing?: boolean }[], codexRows: { partialPricing?: boolean }[]) {
  const claude = claudeRows.some(row => row.partialPricing);
  const codex = codexRows.some(row => row.partialPricing);
  return claude || codex ? { partialPricing: { claude, codex, all: true } } : {};
}

function entryWithinSummaryRange(entry: { timestamp: string }, input: AnalyticsSummaryTaskInput): boolean {
  const day = localDayKey(entry.timestamp);
  return day >= input.since && (!input.until || day <= input.until);
}

function activityDayCount(entries: Array<{ timestamp: string }>, timeZone?: string): number {
  const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  return new Set(entries.map((entry) => zonedDayKey(new Date(entry.timestamp), zone))).size;
}

const DAY_MS = 24 * 3600 * 1000;
const WEEK_MS = 7 * DAY_MS;

async function buildWindowBudgetData(input: WindowBudgetTaskInput, deps: AnalyticsWorkerDependencies): Promise<WindowBudgetData> {
  const now = new Date(input.nowMs);
  const usageEvents = deps.usageEvents ?? await getUsageStore(deps).read(input.usageRange ?? {
    since: new Date(input.nowMs - 28 * DAY_MS).toISOString(),
    until: now.toISOString(),
  });
  const records = portableDailyRecords(usageEvents);
  const perProvider: Record<string, WindowBudgetProviderData> = {};
  const windowStarts = input.providers.map((p) => {
    const resetMs = p.weeklyResetsAt ? new Date(p.weeklyResetsAt).getTime() : null;
    return resetMs !== null && !Number.isNaN(resetMs) ? resetMs - WEEK_MS : input.nowMs - WEEK_MS;
  });
  const quotaSnapshots = await (deps.readQuotaSnapshots ?? readQuotaSnapshots)(getPortableQuotaDir(), input.quotaRange ?? {
    since: new Date(Math.min(...windowStarts)).toISOString(),
    until: new Date(input.nowMs).toISOString(),
  });
  const seriesList = buildWeeklySeriesForProviders(
    quotaSnapshots,
    input.providers.map((p, i) => ({
      provider: p.provider,
      windowStartMs: windowStarts[i],
      planType: p.planType,
      windowsPerWeek: p.windowsPerWeek,
      currentWeeklyPct: p.weeklyUsedPercent,
    })),
    input.nowMs,
    30,
  );
  for (let i = 0; i < input.providers.length; i++) {
    const p = input.providers[i];
    const windowStartMs = windowStarts[i];
    const series = withBudgetMarkers(seriesList[i], p.windowsPerWeek);
    const profile = buildWeeklyProfile(records, p.provider, now);
    const windowStartKey = new Date(windowStartMs).toISOString().slice(0, 10);
    const tokensInCurrentWindow = records
      .filter((r) => r.provider === p.provider && r.date >= windowStartKey)
      .reduce((sum, r) => sum + r.totalTokens, 0);
    const forecast = computeWeeklyForecast({
      weeklyUsedPercent: p.weeklyUsedPercent,
      weeklyResetsAt: p.weeklyResetsAt,
      tokensInCurrentWindow,
      burnRatePctPerHour: p.burnRatePctPerHour,
      pace: p.pace,
      profile,
      now,
    });
    perProvider[p.provider] = {
      series,
      forecast,
      hasSeriesData: series.points.length > 0,
      currentUsage: series.currentUsage ?? null,
    };
  }
  return { perProvider };
}

function portableDailyRecords(events: readonly PortableUsageEvent[]): BackfillDayRecord[] {
  const grouped = new Map<string, BackfillDayRecord>();
  for (const event of events) {
    const date = event.occurredAt.slice(0, 10);
    const key = `${date}\0${event.provider}`;
    const record = grouped.get(key) ?? {
      date,
      provider: event.provider,
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
      costUSD: 0,
      sessionCount: 0,
      models: [],
      perModel: {},
    };
    record.inputTokens += event.inputTokens;
    record.outputTokens += event.outputTokens;
    record.cacheCreationTokens += event.cacheCreationTokens;
    record.cacheReadTokens += event.cacheReadTokens;
    record.totalTokens += event.inputTokens + event.outputTokens + event.cacheCreationTokens + event.cacheReadTokens;
    grouped.set(key, record);
  }
  return [...grouped.values()];
}

const WEEKLY_SPIKE_DELTA_PCT = 20;

interface PortableSeriesState {
  buckets: Map<number, number>;
  resets: string[];
  observations: CurrentWindowObservation[];
  previousFivePct: number | null;
  previousFiveResetsAt: string | null;
}

function buildWeeklySeriesForProviders(
  snapshots: readonly SnapshotEvent[],
  requests: readonly WeeklySeriesRequest[],
  nowMs: number,
  bucketMinutes: number,
): WindowBudgetSeries[] {
  const bucketMs = bucketMinutes * 60_000;
  const states: PortableSeriesState[] = requests.map(() => ({
    buckets: new Map<number, number>(),
    resets: [],
    observations: [],
    previousFivePct: null,
    previousFiveResetsAt: null,
  }));
  for (const snapshot of snapshots) {
    if (snapshot.status !== "ok") continue;
    const timestampMs = Date.parse(snapshot.fetchedAt);
    if (timestampMs > nowMs) continue;
    const weekly = snapshot.windows.find((window) => window.name === "weekly");
    const fiveHour = snapshot.windows.find((window) => window.name === "fiveHour");
    for (let index = 0; index < requests.length; index += 1) {
      const request = requests[index];
      if (snapshot.provider !== request.provider || timestampMs < request.windowStartMs) continue;
      if (typeof request.planType === "string" && snapshot.planType !== request.planType) continue;
      const state = states[index];
      if (typeof weekly?.usedPercent === "number") {
        state.buckets.set(Math.floor(timestampMs / bucketMs) * bucketMs, weekly.usedPercent);
      }
      if (typeof fiveHour?.usedPercent === "number" && typeof weekly?.usedPercent === "number") {
        state.observations.push({
          ts: snapshot.fetchedAt,
          fivePct: fiveHour.usedPercent,
          fiveResetsAt: fiveHour.resetsAt ?? null,
          weeklyPct: weekly.usedPercent,
          weeklyResetsAt: weekly.resetsAt ?? null,
        });
      }
      if (typeof fiveHour?.usedPercent === "number") {
        const resetsAt = fiveHour.resetsAt ?? null;
        const previous = state.previousFivePct === null
          ? null
          : { pct: state.previousFivePct, resetsAt: state.previousFiveResetsAt };
        if (isFiveHourResetConfirmedByDrop(previous, { pct: fiveHour.usedPercent, resetsAt })) {
          state.resets.push(snapshot.fetchedAt);
        }
        state.previousFivePct = fiveHour.usedPercent;
        state.previousFiveResetsAt = resetsAt;
      }
    }
  }
  return states.map((state, index) => {
    const request = requests[index];
    const points = removePortableSpikes([...state.buckets.entries()]
      .sort((left, right) => left[0] - right[0])
      .map(([timestamp, weeklyPct]) => ({ t: new Date(timestamp).toISOString(), weeklyPct })));
    const currentUsage = typeof request.windowsPerWeek === "number"
      && typeof request.currentWeeklyPct === "number"
      ? buildCurrentWindowUsage(state.observations, request.windowsPerWeek, request.currentWeeklyPct)
      : undefined;
    return {
      points: insertBreaks(points),
      fiveHourResets: state.resets,
      ...(currentUsage ? { currentUsage } : {}),
    };
  });
}

function removePortableSpikes(points: WindowBudgetSeries["points"]): WindowBudgetSeries["points"] {
  if (points.length < 2) return points;
  return points.filter((point, index) => {
    if (point.weeklyPct === null) return true;
    const left = index > 0 ? points[index - 1].weeklyPct : null;
    const right = index < points.length - 1 ? points[index + 1].weeklyPct : null;
    const aboveLeft = left === null || point.weeklyPct - left > WEEKLY_SPIKE_DELTA_PCT;
    const aboveRight = right === null || point.weeklyPct - right > WEEKLY_SPIKE_DELTA_PCT;
    return !(aboveLeft && aboveRight);
  });
}

export function quotaSnapshotsToHistoryObservations(snapshots: readonly SnapshotEvent[]): HistoryObservation[] {
  return snapshots.flatMap((snapshot) => {
    if (snapshot.status !== "ok") return [];
    const fiveHour = snapshot.windows.find((window) => window.name === "fiveHour");
    const weekly = snapshot.windows.find((window) => window.name === "weekly");
    if (typeof fiveHour?.usedPercent !== "number" || typeof weekly?.usedPercent !== "number") return [];
    return [{
      provider: snapshot.provider,
      ts: snapshot.fetchedAt,
      fivePct: fiveHour.usedPercent,
      fiveResetsAt: fiveHour.resetsAt ?? null,
      weeklyPct: weekly.usedPercent,
      weeklyResetsAt: weekly.resetsAt ?? null,
    }];
  });
}

// Long-lived worker: requests arrive as messages and are answered by id, so
// the module-level FileParseCaches in the JSONL readers stay warm between
// requests (unchanged files are re-stat'ed, not re-parsed).
async function handleRequest(request: WorkerInput & { id: number }): Promise<void> {
  try {
    const result = await runAnalyticsTask(request);
    parentPort!.postMessage({ id: request.id, ok: true, result });
  } catch (err) {
    parentPort!.postMessage({ id: request.id, ok: false, error: String(err) });
  }
}

if (parentPort) {
  parentPort.on("message", (request: WorkerInput & { id: number }) => {
    void handleRequest(request);
  });
}

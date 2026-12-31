import { getClaudeProjectsDirs, getCodexConfigPaths, getCodexSessionsDirs, getDebugLogDir } from "../config/paths";
import type { Settings } from "../config/settings";
import { defaultSettings } from "../config/settings";
import { isNeutralInternalMarker } from "../portable/eventAdapters";
import { compareOccurredAt } from "../portable/usageEventCodec";
import { basenameAnySeparator } from "../shared/projectName";
import type { PortableUsageEvent } from "../portable/types";
import { getSharedUsageStore, PortableUsageStore } from "../portable/usageStore";
import { calculateCodexUsageCost, readCodexSpeedTierFromPaths } from "../pricing/codex-cost-calculator";
import { readCodexTokensForPeriod, type CodexTier, type CodexTokenEvent } from "../pricing/codex-log-reader";
import { calculateCostBreakdown, sumBreakdown, ZERO_BREAKDOWN } from "../pricing/cost-calculator";
import { HistoricalPricingResolver } from "../pricing/historical-pricing-resolver";
import { readClaudeUsageEntriesForPeriod, type ClaudeUsageEntry } from "../pricing/jsonl-reader";
import { LiteLLMFetcher } from "../pricing/litellm-fetcher";
import { lacksStoredPrice, reconcileStoredCost } from "../pricing/stored-cost";
import { dateParts, zonedHourKey } from "../shared/zonedDate";
import { readBackfillDayRecords } from "./backfill-reader";
import type { BackfillDayRecord, BackfillPerModelEntry, CostMode, ModelBreakdown, ReportRequest, ReportResult, ReportRow, ReportTotals } from "./types";

export type { CodexSpeed, CostMode, ModelBreakdown, ReportRequest, ReportResult, ReportRow, ReportTotals, ReportType } from "./types";

export interface ReportDeps {
  settings?: Settings;
  claudeProjectsDirs?: string[];
  codexSessionsDirs?: string[];
  codexConfigPaths?: string[];
  claudeEntries?: ClaudeUsageEntry[];
  codexEvents?: CodexTokenEvent[];
  backfillLogDir?: string;
  backfillRecords?: BackfillDayRecord[];
  pricingResolver?: HistoricalPricingResolver;
  usageEvents?: PortableUsageEvent[];
  usageStore?: PortableUsageStore;
  readClaudeEntries?: typeof readClaudeUsageEntriesForPeriod;
  readCodexEvents?: typeof readCodexTokensForPeriod;
  readCodexSpeedTier?: typeof readCodexSpeedTierFromPaths;
}

const ZERO_TOTALS: ReportTotals = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  totalTokens: 0,
  costUSD: 0,
};

export function usesDailyRollups(request: ReportRequest): boolean {
  return request.type !== "session" && request.type !== "hourly" && !request.project && !request.instances;
}

async function portableEventsForReport(request: ReturnType<typeof normalizeRequest>, store: PortableUsageStore) {
  return usesDailyRollups(request)
    ? (await store.readDaily(request.timezone)).map(row => row.reportEvent)
    : store.read(portableReadRange(request.since, request.until));
}

export async function generateUsageReport(request: ReportRequest, deps: ReportDeps = {}): Promise<ReportResult> {
  const normalized = normalizeRequest(request);
  const sourceMode = normalizeSourceMode(normalized.source);

  const useBackfill = (sourceMode === "legacy-backfill"
    || (sourceMode === "legacy-auto" && (deps.backfillRecords !== undefined || deps.backfillLogDir !== undefined)))
    && normalized.type !== "session"
    && !normalized.project
    && !normalized.instances;

  if (useBackfill) {
    const sinceDate = normalized.since ? new Date(`${normalized.since}T00:00:00.000Z`) : undefined;
    const records = deps.backfillRecords
      ?? await readBackfillDayRecords(deps.backfillLogDir ?? getDebugLogDir(), sinceDate);
    return finishReport(buildRowsFromBackfill(records, normalized), normalized);
  }

  if (sourceMode === "portable") {
    const events = deps.usageEvents ?? await portableEventsForReport(normalized, deps.usageStore ?? getSharedUsageStore());
    return finishReport(buildPortableRows(events, normalized), normalized);
  }

  const settings = deps.settings ?? defaultSettings;
  const fetcher = new LiteLLMFetcher(settings.pricingOfflineMode);
  const pricingResolver = deps.pricingResolver ?? new HistoricalPricingResolver(fetcher);
  const rows: ReportRow[] = [];
  const start = new Date("1970-01-01T00:00:00.000Z");
  const pathContext = {
    claudeRoots: settings.claudeRoots ?? [],
    codexHomes: settings.codexHomes ?? [],
  };

  if (normalized.provider === "all" || normalized.provider === "claude") {
    const entries = deps.claudeEntries ?? await (deps.readClaudeEntries ?? readClaudeUsageEntriesForPeriod)(
        deps.claudeProjectsDirs ?? getClaudeProjectsDirs(pathContext),
        start,
      );
    rows.push(...(await buildClaudeRows(entries, normalized, pricingResolver)));
  }

  if (normalized.provider === "all" || normalized.provider === "codex") {
    const events = deps.codexEvents ?? await (deps.readCodexEvents ?? readCodexTokensForPeriod)(
        deps.codexSessionsDirs ?? getCodexSessionsDirs(pathContext),
        start,
      );
    const configPaths = deps.codexConfigPaths ?? getCodexConfigPaths(pathContext);
    const speed = normalized.codexSpeed === "auto"
      ? deps.readCodexSpeedTier ? await deps.readCodexSpeedTier(configPaths)
        : configPaths.length === 1 ? await readCodexSpeedTierFromPaths(configPaths) : "standard"
      : normalized.codexSpeed;
    const priced = normalized.codexSpeed === "auto" ? events
      : events.map(event => event.tierSource ? { ...event, speed } : event);
    rows.push(...(await buildCodexRows(priced, normalized, pricingResolver, speed)));
  }

  return finishReport(rows, normalized);
}

function finishReport(rows: ReportRow[], normalized: ReportResult["request"]): ReportResult {
  const sorted = rows
    .sort((a, b) => normalized.order === "asc" ? a.bucket.localeCompare(b.bucket) : b.bucket.localeCompare(a.bucket));
  const limited = applyLimit(sorted, normalized.limit, normalized.order);

  return {
    request: normalized,
    rows: limited,
    totals: sumRows(limited),
    generatedAt: new Date().toISOString(),
  };
}

/** Portable events already contain uncached input and reconciled pricing fields.
 * Aggregate in place, keeping one accumulator per bucket/model instead of a
 * second provider-specific object and a provenance record for every event. */
function buildPortableRows(events: PortableUsageEvent[], request: ReportResult["request"]): ReportRow[] {
  type Group = { bucket: string; project?: string; projectId?: string; last: string;
    fallback: boolean; models: Map<string, ModelBreakdown & typeof ZERO_BREAKDOWN> };
  const groups = { claude: new Map<string, Group>(), codex: new Map<string, Group>() };
  const session = request.type === "session";
  const names = new Map<string, string | undefined>();
  for (const event of events) {
    const { provider, occurredAt, model } = event;
    if (request.provider !== "all" && provider !== request.provider) continue;
    if (isNeutralInternalMarker(event)) continue;
    const day = request.type === "daily" || request.since || request.until ? localDate(occurredAt, request.timezone) : undefined;
    if (day && ((request.since && day < request.since) || (request.until && day > request.until))) continue;
    let project: string | undefined;
    if (session || request.instances || request.project) {
      const raw = event.projectName ?? "";
      if (!names.has(raw)) names.set(raw, basenameAnySeparator(raw));
      project = names.get(raw) ?? (provider === "claude" ? "Unknown project" : ".");
      if (request.project && project !== request.project) continue;
    }
    const bucket = session ? event.sessionKey : request.type === "daily" ? day! : bucketFor(occurredAt, request.type, request.timezone);
    const key = session || request.instances ? bucket + "\0" + (event.projectId ? "id/" + event.projectId : project) : bucket;
    let group = groups[provider].get(key);
    if (!group) {
      group = { bucket, project, projectId: event.projectId, last: occurredAt, fallback: false, models: new Map() };
      groups[provider].set(key, group);
    }
    if (compareOccurredAt(occurredAt, group.last) > 0) group.last = occurredAt;
    if (event.modelOrigin ? event.modelOrigin === "assumed" : model === "gpt-5") group.fallback = true;
    let sum = group.models.get(model);
    if (!sum) {
      sum = { model, ...ZERO_TOTALS, ...ZERO_BREAKDOWN };
      group.models.set(model, sum);
    }
    sum.inputTokens += event.inputTokens;
    sum.outputTokens += event.outputTokens;
    sum.cacheReadTokens += event.cacheReadTokens;
    sum.cacheCreationTokens += event.cacheCreationTokens;
    sum.totalTokens += event.inputTokens + event.outputTokens + event.cacheReadTokens + event.cacheCreationTokens;
    const cost = reconcileStoredCost(event);
    sum.costUSD += cost.costUSD;
    sum.inputCostUSD += cost.inputCostUSD;
    sum.outputCostUSD += cost.outputCostUSD;
    sum.cacheReadCostUSD += cost.cacheReadCostUSD;
    sum.cacheCreationCostUSD += cost.cacheCreationCostUSD;
    // Portable inputs exclude cache tokens. Check each component exactly as the daily rollup does.
    if (lacksStoredPrice(event)) sum.partialPricing = true;
  }
  const rows: ReportRow[] = [];
  for (const provider of ["claude", "codex"] as const) {
    for (const group of groups[provider].values()) {
      const breakdowns = [...group.models.values()];
      rows.push({
        bucket: session ? localDate(group.last, request.timezone) : group.bucket,
        provider, lastActivity: group.last, ...sumBreakdowns(breakdowns),
        models: [...group.models.keys()],
        ...(session ? { session: group.bucket } : {}),
        ...((session || request.instances) && group.projectId ? { projectId: group.projectId } : {}),
        ...(provider === "claude" && group.project ? { project: group.project } : {}),
        ...(provider === "codex" ? { isFallback: group.fallback,
          ...(session || request.instances ? { directory: group.project } : {}) } : {}),
        ...(breakdowns.some(item => item.partialPricing) ? { partialPricing: true } : {}),
        ...(request.breakdown ? { modelBreakdowns: breakdowns } : {}),
      });
    }
  }
  return rows;
}

async function buildClaudeRows(
  entries: ClaudeUsageEntry[],
  request: ReturnType<typeof normalizeRequest>,
  pricingResolver: HistoricalPricingResolver,
): Promise<ReportRow[]> {
  const filtered = request.project
    ? entries.filter((entry) => entry.project === request.project)
    : entries;
  const dated = filtered.filter((entry) => entryInDateRange(entry.timestamp, request.timezone, request.since, request.until));
  const buckets = new Map<string, ClaudeUsageEntry[]>();
  for (const entry of dated) {
    const bucket = request.type === "session"
      ? `${entry.project}/${entry.session}`
      : bucketFor(entry.timestamp, request.type, request.timezone);
    const key = request.instances && request.type !== "session"
      ? `${bucket}\0${entry.project}`
      : bucket;
    const list = buckets.get(key) ?? [];
    list.push(entry);
    buckets.set(key, list);
  }

  const rows: ReportRow[] = [];
  for (const [key, list] of buckets) {
    const [bucket, project] = key.split("\0");
    const costed = await costClaudeEntries(list, request.costMode, pricingResolver);
    const lastActivity = list.map((entry) => entry.timestamp).sort().at(-1);
    rows.push({
      bucket: request.type === "session" ? localDate(lastActivity ?? list[0].timestamp, request.timezone) : bucket,
      provider: "claude",
      ...(project ? { project } : request.type === "session" || request.project ? { project: list[0].project } : {}),
      ...(request.type === "session" ? { session: list[0].session } : {}),
      ...(lastActivity ? { lastActivity } : {}),
      ...costed.totals,
      models: costed.breakdowns.map((item) => item.model),
      ...(request.breakdown ? { modelBreakdowns: costed.breakdowns } : {}),
    });
  }
  return rows;
}

async function buildCodexRows(
  events: CodexTokenEvent[],
  request: ReturnType<typeof normalizeRequest>,
  pricingResolver: HistoricalPricingResolver,
  speed: CodexTier,
): Promise<ReportRow[]> {
  const filtered = request.project
    ? events.filter((event) => event.directory.includes(request.project!) || event.session.includes(request.project!))
    : events;
  const dated = filtered.filter((event) => entryInDateRange(event.timestamp, request.timezone, request.since, request.until));
  const buckets = new Map<string, CodexTokenEvent[]>();
  for (const event of dated) {
    const bucket = request.type === "session"
      ? `${event.directory}/${event.session}`
      : bucketFor(event.timestamp, request.type, request.timezone);
    const key = request.instances && request.type !== "session"
      ? `${bucket}\0${event.directory}`
      : bucket;
    const list = buckets.get(key) ?? [];
    list.push(event);
    buckets.set(key, list);
  }

  const rows: ReportRow[] = [];
  for (const [key, list] of buckets) {
    const [bucket, directory] = key.split("\0");
    const breakdowns = await costCodexBreakdowns(list, pricingResolver, speed);
    const totals = sumBreakdowns(breakdowns);
    const lastActivity = list.map((entry) => entry.timestamp).sort().at(-1);
    rows.push({
      bucket: request.type === "session" ? localDate(lastActivity ?? list[0].timestamp, request.timezone) : bucket,
      provider: "codex",
      ...(breakdowns.some(item => item.partialPricing) ? { partialPricing: true } : {}),
      ...(directory ? { directory } : request.type === "session" ? { directory: list[0].directory } : {}),
      ...(request.type === "session" ? { session: list[0].session } : {}),
      ...(lastActivity ? { lastActivity } : {}),
      ...totals,
      models: breakdowns.map((item) => item.model),
      isFallback: list.some((entry) => entry.isFallback),
      ...(request.breakdown ? { modelBreakdowns: breakdowns } : {}),
    });
  }
  return rows;
}

function buildRowsFromBackfill(
  records: BackfillDayRecord[],
  request: ReturnType<typeof normalizeRequest>,
): ReportRow[] {
  const filtered = records.filter((r) => {
    if (request.provider !== "all" && r.provider !== request.provider) return false;
    if (request.since && r.date < request.since) return false;
    if (request.until && r.date > request.until) return false;
    return true;
  });

  const buckets = new Map<string, BackfillDayRecord[]>();
  for (const r of filtered) {
    const timestamp = `${r.date}T12:00:00.000Z`;
    const bucket = bucketFor(timestamp, request.type, request.timezone);
    const key = `${r.provider}\0${bucket}`;
    const list = buckets.get(key) ?? [];
    list.push(r);
    buckets.set(key, list);
  }

  const rows: ReportRow[] = [];
  for (const [key, list] of buckets) {
    const [provider, bucket] = key.split("\0") as ["claude" | "codex", string];
    const totals = list.reduce(
      (acc, r) => ({
        inputTokens: acc.inputTokens + r.inputTokens,
        outputTokens: acc.outputTokens + r.outputTokens,
        cacheCreationTokens: acc.cacheCreationTokens + r.cacheCreationTokens,
        cacheReadTokens: acc.cacheReadTokens + r.cacheReadTokens,
        totalTokens: acc.totalTokens + r.totalTokens,
        costUSD: acc.costUSD + r.costUSD,
      }),
      { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 0, costUSD: 0 },
    );

    const modelSet = new Set<string>();
    const modelAgg = new Map<string, BackfillPerModelEntry>();
    for (const r of list) {
      r.models.forEach((m) => modelSet.add(m));
      for (const [model, pm] of Object.entries(r.perModel)) {
        const acc = modelAgg.get(model) ?? { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, reasoningOutputTokens: 0, totalTokens: 0, costUSD: 0, inputCostUSD: 0, outputCostUSD: 0, cacheCreationCostUSD: 0, cacheReadCostUSD: 0 };
        modelAgg.set(model, {
          inputTokens: acc.inputTokens + pm.inputTokens,
          outputTokens: acc.outputTokens + pm.outputTokens,
          cacheCreationTokens: acc.cacheCreationTokens + pm.cacheCreationTokens,
          cacheReadTokens: acc.cacheReadTokens + pm.cacheReadTokens,
          reasoningOutputTokens: acc.reasoningOutputTokens + pm.reasoningOutputTokens,
          totalTokens: acc.totalTokens + pm.totalTokens,
          costUSD: acc.costUSD + pm.costUSD,
          inputCostUSD: (acc.inputCostUSD ?? 0) + (pm.inputCostUSD ?? 0),
          outputCostUSD: (acc.outputCostUSD ?? 0) + (pm.outputCostUSD ?? 0),
          cacheCreationCostUSD: (acc.cacheCreationCostUSD ?? 0) + (pm.cacheCreationCostUSD ?? 0),
          cacheReadCostUSD: (acc.cacheReadCostUSD ?? 0) + (pm.cacheReadCostUSD ?? 0),
        });
      }
    }

    const row: ReportRow = {
      bucket,
      provider,
      ...totals,
      models: Array.from(modelSet),
    };

    if (request.breakdown) {
      row.modelBreakdowns = Array.from(modelAgg.entries()).map(([model, pm]) => ({
        model,
        inputTokens: pm.inputTokens,
        outputTokens: pm.outputTokens,
        cacheCreationTokens: pm.cacheCreationTokens,
        cacheReadTokens: pm.cacheReadTokens,
        totalTokens: pm.totalTokens,
        costUSD: pm.costUSD,
        inputCostUSD: pm.inputCostUSD,
        outputCostUSD: pm.outputCostUSD,
        cacheCreationCostUSD: pm.cacheCreationCostUSD,
        cacheReadCostUSD: pm.cacheReadCostUSD,
      }));
    }

    rows.push(row);
  }
  return rows;
}

async function costClaudeEntries(
  entries: ClaudeUsageEntry[],
  mode: CostMode,
  pricingResolver: HistoricalPricingResolver,
): Promise<{ totals: ReportTotals; breakdowns: ModelBreakdown[] }> {
  const byModel = new Map<string, ClaudeUsageEntry[]>();
  for (const entry of entries) {
    const list = byModel.get(entry.model) ?? [];
    list.push(entry);
    byModel.set(entry.model, list);
  }

  const breakdowns: ModelBreakdown[] = await Promise.all([...byModel].map(async ([model, list]) => {
    const totals = list.reduce((acc, entry) => addEntryTotals(acc, entry), { ...ZERO_TOTALS });
    let costUSD = 0;
    let components = { ...ZERO_BREAKDOWN };
    for (const entry of list) {
      const sourceCost = entry.costUSD;
      const useSourceCost = mode !== "calculate" && sourceCost !== undefined;
      if (useSourceCost) {
        costUSD += sourceCost;
        // Source costs are authoritative and must not cause a pricing lookup or epoch write.
        components.outputCostUSD += sourceCost;
        continue;
      }
      if (mode === "display") continue;
      const pricing = await pricingResolver.getModelPricing(model, entry.timestamp);
      const entryComponents = pricing ? calculateCostBreakdown({
        model: entry.model, timestamp: entry.timestamp,
        input_tokens: entry.inputTokens,
        output_tokens: entry.outputTokens,
        cache_creation_input_tokens: entry.cacheCreationTokens,
        cache_creation_1h_input_tokens: entry.cacheCreation1hTokens,
        speed: entry.speed,
        cache_read_input_tokens: entry.cacheReadTokens,
      }, pricing) : ZERO_BREAKDOWN;
      costUSD += sumBreakdown(entryComponents);
      components = {
        inputCostUSD: components.inputCostUSD + entryComponents.inputCostUSD,
        outputCostUSD: components.outputCostUSD + entryComponents.outputCostUSD,
        cacheCreationCostUSD: components.cacheCreationCostUSD + entryComponents.cacheCreationCostUSD,
        cacheReadCostUSD: components.cacheReadCostUSD + entryComponents.cacheReadCostUSD,
      };
    }
    return { model, ...totals, costUSD, ...components };
  }));
  return { totals: sumBreakdowns(breakdowns), breakdowns };
}

async function costCodexBreakdowns(
  events: CodexTokenEvent[],
  pricingResolver: HistoricalPricingResolver,
  speed: CodexTier,
): Promise<ModelBreakdown[]> {
  const byModel = new Map<string, CodexTokenEvent[]>();
  for (const event of events) {
    const list = byModel.get(event.model) ?? [];
    list.push(event);
    byModel.set(event.model, list);
  }
  const breakdowns: ModelBreakdown[] = await Promise.all([...byModel].map(async ([model, list]) => {
    const totals = list.reduce((acc, event) => ({
      // INPUT shows uncached tokens only (input − cached), consistent with the
      // Claude reader and the live-tab path in subscription-factor.ts.
      inputTokens: acc.inputTokens + Math.max(0, event.inputTokens - event.cachedInputTokens - (event.cacheCreationTokens ?? 0)),
      outputTokens: acc.outputTokens + event.outputTokens,
      cacheCreationTokens: acc.cacheCreationTokens + (event.cacheCreationTokens ?? 0),
      cacheReadTokens: acc.cacheReadTokens + event.cachedInputTokens,
      totalTokens: acc.totalTokens + event.totalTokens,
      costUSD: 0,
    }), { ...ZERO_TOTALS });
    const live = await calculateCodexUsageCost(list, pricingResolver, speed);
    const c = live.breakdown;
    const partial = live.missingPricingModels.length > 0;
    return {
      model,
      ...totals,
      costUSD: sumBreakdown(c),
      ...(partial ? { partialPricing: true } : {}),
      ...c,
    };
  }));
  return breakdowns;
}

function normalizeRequest(request: ReportRequest) {
  return {
    provider: request.provider ?? "all",
    type: request.type ?? "daily",
    since: request.since,
    until: request.until,
    timezone: request.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    project: request.project?.trim() || undefined,
    instances: Boolean(request.instances),
    costMode: request.costMode ?? "auto",
    codexSpeed: request.codexSpeed ?? "auto",
    order: request.order ?? "desc",
    breakdown: Boolean(request.breakdown),
    source: request.source ?? "portable",
    limit: request.limit ? Math.max(1, Math.floor(Number(request.limit))) : undefined,
  } as const;
}

type NormalizedSourceMode = "portable" | "legacy-auto" | "legacy-live" | "legacy-backfill";

function normalizeSourceMode(source: ReportRequest["source"]): NormalizedSourceMode {
  if (source === undefined || source === "portable") return "portable";
  if (source === "live") return "legacy-live";
  if (source === "backfill") return "legacy-backfill";
  return "legacy-auto";
}

/** Exported so batched callers read exactly the range a single report would. */
export function portableReadRange(since?: string, until?: string): { since?: string; until?: string } {
  return {
    ...(since ? { since: shiftedUtcBoundary(since, -1, false) } : {}),
    ...(until ? { until: shiftedUtcBoundary(until, 1, true) } : {}),
  };
}

function shiftedUtcBoundary(day: string, days: number, endOfDay: boolean): string {
  const date = new Date(`${day}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString();
}

function bucketFor(timestamp: string, type: string, timezone: string): string {
  const date = new Date(timestamp);
  if (type === "monthly") return localDate(timestamp, timezone).slice(0, 7);
  if (type === "weekly") return isoWeekBucket(date, timezone);
  if (type === "hourly") return zonedHourKey(date, timezone);
  return localDate(timestamp, timezone);
}


function localDate(timestamp: string, timezone: string): string {
  const parts = dateParts(new Date(timestamp), timezone);
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
}

function isoWeekBucket(date: Date, timezone: string): string {
  const parts = dateParts(date, timezone);
  const utc = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((utc.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
  return `${utc.getUTCFullYear()}-W${pad(week)}`;
}

export function entryInDateRange(timestamp: string, timezone: string, since?: string, until?: string): boolean {
  if (!since && !until) return true;
  const date = localDate(timestamp, timezone);
  if (since && date < since) return false;
  if (until && date > until) return false;
  return true;
}

function addEntryTotals(acc: ReportTotals, entry: ClaudeUsageEntry): ReportTotals {
  return {
    inputTokens: acc.inputTokens + entry.inputTokens,
    outputTokens: acc.outputTokens + entry.outputTokens,
    cacheCreationTokens: acc.cacheCreationTokens + entry.cacheCreationTokens,
    cacheReadTokens: acc.cacheReadTokens + entry.cacheReadTokens,
    totalTokens: acc.totalTokens + entry.inputTokens + entry.outputTokens + entry.cacheCreationTokens + entry.cacheReadTokens,
    costUSD: acc.costUSD,
  };
}

function sumBreakdowns(breakdowns: ModelBreakdown[]): ReportTotals {
  return breakdowns.reduce((acc, item) => ({
    inputTokens: acc.inputTokens + item.inputTokens,
    outputTokens: acc.outputTokens + item.outputTokens,
    cacheCreationTokens: acc.cacheCreationTokens + item.cacheCreationTokens,
    cacheReadTokens: acc.cacheReadTokens + item.cacheReadTokens,
    totalTokens: acc.totalTokens + item.totalTokens,
    costUSD: acc.costUSD + item.costUSD,
  }), { ...ZERO_TOTALS });
}

function sumRows(rows: ReportRow[]): ReportTotals {
  return rows.reduce((acc, row) => ({
    inputTokens: acc.inputTokens + row.inputTokens,
    outputTokens: acc.outputTokens + row.outputTokens,
    cacheCreationTokens: acc.cacheCreationTokens + row.cacheCreationTokens,
    cacheReadTokens: acc.cacheReadTokens + row.cacheReadTokens,
    totalTokens: acc.totalTokens + row.totalTokens,
    costUSD: acc.costUSD + row.costUSD,
  }), { ...ZERO_TOTALS });
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function applyLimit(rows: ReportRow[], limit: number | undefined, _order: "asc" | "desc"): ReportRow[] {
  if (!limit) return rows;
  // rows are already sorted; collect unique buckets and keep the most recent `limit` of them
  const uniqueBuckets = [...new Set(rows.map(r => r.bucket))].sort();
  const kept = new Set(uniqueBuckets.slice(-limit));
  return rows.filter(r => kept.has(r.bucket));
}

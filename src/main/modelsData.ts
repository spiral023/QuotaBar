import { aggregateDaily, type DailyUsageRollup } from "../portable/dailyRollups";
import fs from "node:fs/promises";
import path from "node:path";
import type { Settings } from "../config/settings";
import { defaultSettings } from "../config/settings";
import { normalizeModelName, isIgnoredModel, modelFamilyKey } from "../shared/modelNames";
import { getSharedUsageStore, PortableUsageStore } from "../portable/usageStore";
import type { PortableUsageEvent } from "../portable/types";
import { isNeutralInternalMarker } from "../portable/eventAdapters";
import { lacksStoredPrice } from "../pricing/stored-cost";

export interface ModelDay {
  partialPricing?: boolean;
  date: string; // YYYY-MM-DD in the selected report timezone
  provider: "claude" | "codex";
  model: string; // normalisiert
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  costUSD: number;
  // Kosten je Token-Typ (Summe == costUSD). 0 für vor v2 geschriebene Backfill-Tage.
  inputCostUSD: number;
  outputCostUSD: number;
  cacheCreationCostUSD: number;
  cacheReadCostUSD: number;
}

export interface ModelPricingRate {
  inputPerMTok: number;
  cacheReadPerMTok: number;
}

export interface BenchmarkIndex {
  label: string;
  source: string;
  asOf: string;
  methodology: string;
  methodologyUrl: string;
  reasoningNote: string;
  scores: Record<string, number>;
}

export interface ModelsData {
  days: ModelDay[];
  benchmarks: Record<string, number>;
  benchmarksAsOf: string;
  benchmarkIndexes: Record<string, BenchmarkIndex>;
  pricing: Record<string, ModelPricingRate>;
  /** Mindest-Token-Anteil (%) für Berücksichtigung in KPI/Scatter (aus Settings). */
  minModelTokenSharePct: number;
  generatedAt: string;
}

export interface ModelsDataDeps {
  timeZone?: string;
  settings?: Settings;
  usageEvents?: PortableUsageEvent[];
  usageStore?: PortableUsageStore;
  usageRange?: { since: string; until: string };
  benchmarksFile?: string;
}

// tsc kopiert keine JSON-Dateien nach dist/ — zur Laufzeit aus src/ lesen
const DEFAULT_BENCHMARKS_FILE = path.join(__dirname, "..", "..", "src", "config", "model-benchmarks.json");

export async function buildModelsData(deps: ModelsDataDeps = {}): Promise<ModelsData> {
  const settings = deps.settings ?? defaultSettings;
  const usageRange = deps.usageRange ?? {
    since: "1970-01-01T00:00:00.000Z",
    until: new Date().toISOString(),
  };
  const zone = deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const rollups = deps.usageEvents !== undefined
    ? aggregateDaily(deps.usageEvents, zone)
    : await (deps.usageStore ?? getSharedUsageStore()).readDaily(zone, usageRange);

  const dayMap = new Map<string, ModelDay>();
  for (const { day, rawEvent: event } of rollups) {
    if (isNeutralInternalMarker(event)) continue;
    addDay(dayMap, day, event.provider, event.model, {
      inputTokens: event.inputTokens,
      outputTokens: event.outputTokens,
      cacheCreationTokens: event.cacheCreationTokens,
      cacheReadTokens: event.cacheReadTokens,
      totalTokens: event.inputTokens + event.outputTokens + event.cacheCreationTokens + event.cacheReadTokens,
      costUSD: storedCost(event),
      ...(lacksStoredPrice(event) ? { partialPricing: true } : {}),
      inputCostUSD: event.inputCostUSD ?? 0,
      outputCostUSD: event.outputCostUSD ?? 0,
      cacheCreationCostUSD: event.cacheCreationCostUSD ?? 0,
      cacheReadCostUSD: event.cacheReadCostUSD ?? 0,
    });
  }

  const days = Array.from(dayMap.values())
    .sort((a, b) => a.date.localeCompare(b.date) || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));

  const { benchmarks, benchmarksAsOf, benchmarkIndexes } = await readBenchmarks(deps.benchmarksFile ?? DEFAULT_BENCHMARKS_FILE);
  // Match provider-qualified IDs without changing usage groups or pricing keys.
  for (const model of new Set(days.map(day => day.model))) {
    const key = benchmarkModelKey(model);
    for (const { scores } of Object.values(benchmarkIndexes)) {
      if (scores[model] === undefined && typeof scores[key] === "number") scores[model] = scores[key];
    }
  }
  const pricing = collectPricing(rollups);

  return {
    days, benchmarks, benchmarksAsOf, benchmarkIndexes, pricing,
    minModelTokenSharePct: settings.minModelTokenSharePct,
    generatedAt: new Date().toISOString(),
  };
}

function benchmarkModelKey(model: string): string {
  const key = model.trim().toLowerCase()
    .replace(/^(?:ollama|ollama_chat|lmstudio|lm_studio|llamacpp|vllm|local|hf|huggingface|openrouter|together_ai|deepinfra|nebius|groq)\//, "")
    .replace(/^(?:qwen|qwencloud|dashscope|google|gemini|vertex_ai|deepseek(?:-ai)?|moonshotai|moonshot|mistralai|mistral|nvidia|minimax(?:ai)?|z-ai|zai|zai-org|openai|anthropic|xai)\//, "")
    .replace(/\.gguf$/, "")
    .replace(/[-:]i?q[2-8](?:[_-][0-9kmsl]+)*$/, "")
    .replace(/-gguf$/, "")
    .replace(/[ _]+/g, "-")
    .replace(/^qwen-?4[:-]35b(?:-a3b)?$/, "qwen4-35b-a3b")
    .replace(/^(claude-\w+-\d+)\.(\d+)$/, "$1-$2");
  return modelFamilyKey(key);
}

type DayTotals = Omit<ModelDay, "date" | "provider" | "model">;

function addDay(
  map: Map<string, ModelDay>,
  date: string,
  provider: "claude" | "codex",
  rawModel: string,
  totals: DayTotals,
): void {
  if (rawModel === "<synthetic>") return;
  const model = isIgnoredModel(rawModel) ? "Unknown model" : normalizeModelName(rawModel);
  const key = `${date}\0${provider}\0${model}`;
  const existing = map.get(key);
  if (existing) {
    existing.inputTokens += totals.inputTokens;
    existing.outputTokens += totals.outputTokens;
    existing.cacheCreationTokens += totals.cacheCreationTokens;
    existing.cacheReadTokens += totals.cacheReadTokens;
    existing.totalTokens += totals.totalTokens;
    existing.costUSD += totals.costUSD;
    if (totals.partialPricing) existing.partialPricing = true;
    existing.inputCostUSD += totals.inputCostUSD;
    existing.outputCostUSD += totals.outputCostUSD;
    existing.cacheCreationCostUSD += totals.cacheCreationCostUSD;
    existing.cacheReadCostUSD += totals.cacheReadCostUSD;
  } else {
    map.set(key, { date, provider, model, ...totals });
  }
}

function storedCost(event: PortableUsageEvent): number {
  return event.costUSD ?? (event.inputCostUSD ?? 0) + (event.outputCostUSD ?? 0)
    + (event.cacheCreationCostUSD ?? 0) + (event.cacheReadCostUSD ?? 0);
}

async function readBenchmarks(file: string): Promise<{
  benchmarks: Record<string, number>;
  benchmarksAsOf: string;
  benchmarkIndexes: Record<string, BenchmarkIndex>;
}> {
  try {
    const json = JSON.parse(await fs.readFile(file, "utf8")) as {
      asOf?: string;
      source?: string;
      scores?: Record<string, unknown>;
      indexes?: Record<string, {
        label?: string;
        source?: string;
        asOf?: string;
        methodology?: string;
        methodologyUrl?: string;
        reasoningNote?: string;
        scores?: Record<string, unknown>;
      }>;
    };
    const parseIndex = (index: NonNullable<typeof json.indexes>[string]): BenchmarkIndex => {
      const scores: Record<string, number> = {};
      for (const [model, score] of Object.entries(index.scores ?? {})) {
        if (typeof score === "number" && Number.isFinite(score)) scores[model] = score;
      }
      return {
        label: index.label ?? "Intelligence",
        source: index.source ?? "Artificial Analysis",
        asOf: index.asOf ?? "",
        methodology: index.methodology ?? "",
        methodologyUrl: index.methodologyUrl ?? "",
        reasoningNote: index.reasoningNote ?? "",
        scores,
      };
    };
    const benchmarkIndexes: Record<string, BenchmarkIndex> = {};
    for (const [key, index] of Object.entries(json.indexes ?? {})) {
      benchmarkIndexes[key] = parseIndex(index);
    }
    if (Object.keys(benchmarkIndexes).length === 0) {
      benchmarkIndexes.intelligence = parseIndex({
        label: "Intelligence", source: json.source, asOf: json.asOf, scores: json.scores,
      });
    }
    const defaultIndex = benchmarkIndexes.intelligence ?? Object.values(benchmarkIndexes)[0];
    return { benchmarks: defaultIndex?.scores ?? {}, benchmarksAsOf: defaultIndex?.asOf ?? "", benchmarkIndexes };
  } catch {
    return { benchmarks: {}, benchmarksAsOf: "", benchmarkIndexes: {} };
  }
}

function collectPricing(rows: readonly DailyUsageRollup[]): Record<string, ModelPricingRate> {
  const result: Record<string, ModelPricingRate> = {};
  const grouped = new Map<string, DailyUsageRollup["pricing"]>();
  for (const row of rows) {
    if (isIgnoredModel(row.rawEvent.model)) continue;
    const model = normalizeModelName(row.rawEvent.model);
    const current = grouped.get(model);
    if (!current) grouped.set(model, { ...row.pricing });
    else {
      current.inputComplete &&= row.pricing.inputComplete;
      current.cacheComplete &&= row.pricing.cacheComplete;
      current.inputTokens += row.pricing.inputTokens;
      current.cacheTokens += row.pricing.cacheTokens;
      current.inputCost += row.pricing.inputCost;
      current.cacheCost += row.pricing.cacheCost;
    }
  }
  for (const [model, pricing] of grouped) {
    if (!pricing.inputComplete || !pricing.cacheComplete || pricing.inputTokens === 0) continue;
    result[model] = {
      inputPerMTok: pricing.inputCost / pricing.inputTokens * 1e6,
      cacheReadPerMTok: pricing.cacheTokens > 0 ? pricing.cacheCost / pricing.cacheTokens * 1e6 : 0,
    };
  }
  return result;
}

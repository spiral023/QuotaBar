import fs from "node:fs/promises";
import path from "node:path";
import type { ModelPricing } from "./cost-calculator";
import { httpFetch } from "../main/httpClient";
import { log } from "../main/logging";
import { recordDataSourceStatus } from "../main/dataSourceStatus";
import { getLiteLLMModelPricesPath } from "../config/paths";
import { modelFamilyKey } from "../shared/modelNames";

export type { ModelPricing };

export const LITELLM_PRICING_SOURCE =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

// Anthropic prices per LiteLLM as of 2026-11-23. Each model generation gets its
// own key: a dated or variant name resolves to its generation, while a newer
// version number does not fall back to an older, differently priced key.
const OPUS_4_5_PRICING: ModelPricing = {
  input_cost_per_token: 5e-6,
  output_cost_per_token: 2.5e-5,
  cache_creation_input_token_cost: 6.25e-6,
  cache_read_input_token_cost: 5e-7,
};

const SONNET_4_PRICING: ModelPricing = {
  input_cost_per_token: 3e-6,
  output_cost_per_token: 1.5e-5,
  cache_creation_input_token_cost: 3.75e-6,
  cache_read_input_token_cost: 3e-7,
};

function perMillion(input: number, output: number, read: number, write?: number): ModelPricing {
  return {
    input_cost_per_token: input / 1e6,
    output_cost_per_token: output / 1e6,
    cache_read_input_token_cost: read / 1e6,
    ...(write === undefined ? {} : { cache_creation_input_token_cost: write / 1e6 }),
  };
}

// Standard USD rates from LiteLLM, 2026-12-12. Match only known IDs and
// provider routes so a partial name cannot silently select a paid variant.
const STANDARD_RATES: Record<string, ModelPricing> = {
  "gpt-5.6": perMillion(5, 30, .5, 6.25),
  "gpt-5.6-sol": perMillion(5, 30, .5, 6.25),
  "gpt-5.6-terra": perMillion(2, 12, .2, 2.5),
  "gpt-5.6-luna": perMillion(.2, 1.2, .02, .25),
  "gpt-6-astra": perMillion(10, 50, 1, 12.5),
  "gpt-6-sol": perMillion(2, 10, .2, 2.5),
  "gpt-6-luna": perMillion(.1, .5, .01, .125),
  "gpt-6.1-sol": perMillion(2, 10, .1, 2.5),
  "gpt-6.1-terra": perMillion(1, 5, .05, 1.25),
  "gpt-6.2-astra": perMillion(8, 40, .4, 10),
  "gpt-6.2-sol": perMillion(2, 10, .1, 2.5),
  "gpt-6.3-astra": perMillion(8, 40, .4, 10),
  "gemini-4-neon": perMillion(3, 15, .15),
  "gemini-4-carbon": perMillion(4, 20, .2),
  "gemini-4-argon": perMillion(4, 20, .2),
  "gemini-4-hydrogen": perMillion(1.5, 7.5, .075),
  "gemini-3.8-flash": perMillion(.75, 3.75, .075),
  "gemini-3.5-flash-lite": perMillion(.3, 2.5, .03),
  "gemini-3.1-flash-lite": perMillion(.25, 1.5, .025),
  // QwenCloud international, 5-minute writes: https://docs.qwencloud.com/models/qwen4-35b-a3b
  "qwen4-35b-a3b": perMillion(.06, .36, .003, .075),
  "qwen4-max": perMillion(1.5, 4.5, .075, 1.875),
  "qwen3.8-max": perMillion(2, 6, .25),
  "kimi-k3.1-pro": perMillion(2, 10, .2, 2),
  "kimi-k3": perMillion(3, 15, .3, 3),
  "glm-5.4": perMillion(1.4, 4.4, .26),
  "glm-5.3": perMillion(1.4, 4.4, .26),
  "glm-5.3-flash": perMillion(.15, .5, .03),
  "grok-4.7": perMillion(2, 6, .5),
  "mistral-large-4": perMillion(.7, 2.1, .07),
  "minimax-m3": perMillion(.3, 1.2, .06),
  "minimax-m3.1-flash": perMillion(.15, .6, .015),
  "opencode_go/minimax-m4": perMillion(.8, 3.1, .05),
  "deepinfra/qwen/qwen3.8-27b": perMillion(.4, 3, .04),
  "dashscope/deepseek-v4-pro-0813": perMillion(1.32, 3.96, .132),
  "dashscope/deepseek-v4.1-flash-1017": perMillion(.3, 1.2, .006),
  "deepinfra/deepseek-ai/deepseek-v4.1-flash-1017": perMillion(.14, .42, .0042),
};

// Prefer the native provider's live entry over a bare fallback when available.
const NATIVE_ROUTES: Record<string, string[]> = {
  gpt: ["openai"],
  gemini: ["gemini", "google", "vertex_ai"],
  qwen: ["dashscope", "qwencloud"],
  kimi: ["moonshot"],
  glm: ["zai"],
  grok: ["xai"],
  mistral: ["mistral"],
  minimax: ["minimax"],
};

function nativeRoutes(model: string): string[] {
  const family = model.match(/^[a-z]+/)?.[0] ?? "";
  return Object.hasOwn(NATIVE_ROUTES, family) ? NATIVE_ROUTES[family] : [];
}

const FALLBACK_PRICES: Record<string, ModelPricing> = {
  ...STANDARD_RATES,
  "claude-opus-4": {
    input_cost_per_token: 1.5e-5,
    output_cost_per_token: 7.5e-5,
    cache_creation_input_token_cost: 1.875e-5,
    cache_read_input_token_cost: 1.5e-6,
    provider_specific_entry: { fast: 6 },
  },
  "claude-opus-4-1": {
    input_cost_per_token: 1.5e-5,
    output_cost_per_token: 7.5e-5,
    cache_creation_input_token_cost: 1.875e-5,
    cache_read_input_token_cost: 1.5e-6,
  },
  "claude-opus-4-5": { ...OPUS_4_5_PRICING },
  // Fast mode on Opus 4.6 is billed at six times the standard rate.
  "claude-opus-4-6": { ...OPUS_4_5_PRICING, provider_specific_entry: { fast: 6 } },
  "claude-opus-4-7": { ...OPUS_4_5_PRICING },
  "claude-opus-4-8": { ...OPUS_4_5_PRICING, provider_specific_entry: { fast: 2 } },
  "claude-opus-5": { ...OPUS_4_5_PRICING, provider_specific_entry: { fast: 2 } },
  "claude-opus-5-5": {
    input_cost_per_token: 4e-6,
    output_cost_per_token: 2e-5,
    cache_creation_input_token_cost: 5e-6,
    cache_read_input_token_cost: 2e-7,
    provider_specific_entry: { fast: 2 },
  },
  "claude-sonnet-4": { ...SONNET_4_PRICING },
  "claude-sonnet-4-5": { ...SONNET_4_PRICING },
  "claude-sonnet-4-6": { ...SONNET_4_PRICING },
  "claude-sonnet-5": {
    input_cost_per_token: 2e-6,
    output_cost_per_token: 1e-5,
    cache_creation_input_token_cost: 2.5e-6,
    cache_read_input_token_cost: 2e-7,
  },
  "claude-sonnet-5-5": {
    input_cost_per_token: 2e-6,
    output_cost_per_token: 1e-5,
    cache_creation_input_token_cost: 2.5e-6,
    cache_read_input_token_cost: 1e-7,
  },
  "claude-haiku-4-5": {
    input_cost_per_token: 1e-6,
    output_cost_per_token: 5e-6,
    cache_creation_input_token_cost: 1.25e-6,
    cache_read_input_token_cost: 1e-7,
  },
  "claude-haiku-5-5": {
    input_cost_per_token: 1e-7,
    output_cost_per_token: 5e-7,
    cache_creation_input_token_cost: 1.25e-7,
    cache_read_input_token_cost: 1e-8,
  },
  "claude-fable-5": {
    input_cost_per_token: 1e-5,
    output_cost_per_token: 5e-5,
    cache_creation_input_token_cost: 1.25e-5,
    cache_read_input_token_cost: 1e-6,
  },
  "claude-fable-5-1": {
    input_cost_per_token: 1e-5,
    output_cost_per_token: 5e-5,
    cache_creation_input_token_cost: 1.25e-5,
    cache_read_input_token_cost: 2.5e-7,
  },
  "claude-fable-5-2": {
    input_cost_per_token: 8e-6,
    output_cost_per_token: 4e-5,
    cache_creation_input_token_cost: 1e-5,
    cache_read_input_token_cost: 2e-7,
    provider_specific_entry: { fast: 2 },
  },
  "gpt-4o": {
    input_cost_per_token: 2.5e-6,
    output_cost_per_token: 1e-5,
  },
  "gpt-5.5": {
    input_cost_per_token: 5e-6,
    output_cost_per_token: 30e-6,
    cache_read_input_token_cost: 0.5e-6,
    provider_specific_entry: { fast: 2.5, flex: 0.5 },
  },
  "gpt-5.4-pro": { input_cost_per_token: 30e-6, output_cost_per_token: 180e-6 },
  "gpt-5.5-pro": { input_cost_per_token: 30e-6, output_cost_per_token: 180e-6 },
  "gpt-5.4-mini": {
    input_cost_per_token: 0.75e-6,
    output_cost_per_token: 4.5e-6,
    cache_read_input_token_cost: 0.075e-6,
  },
  "gpt-5.4": {
    input_cost_per_token: 2.5e-6,
    output_cost_per_token: 15e-6,
    cache_read_input_token_cost: 0.25e-6,
    provider_specific_entry: { fast: 2, flex: 0.5 },
  },
  "gpt-5.3": {
    input_cost_per_token: 2e-6,
    output_cost_per_token: 12e-6,
    cache_read_input_token_cost: 0.2e-6,
  },
  // Priced unlike "gpt-5.3", which the fuzzy match would otherwise pick offline.
  "gpt-5.3-codex": {
    input_cost_per_token: 1.75e-6,
    output_cost_per_token: 14e-6,
    cache_read_input_token_cost: 0.175e-6,
  },
  "gpt-5.2": {
    input_cost_per_token: 1.75e-6,
    output_cost_per_token: 14e-6,
    cache_read_input_token_cost: 0.175e-6,
  },
  "gpt-5.1": {
    input_cost_per_token: 1.25e-6,
    output_cost_per_token: 10e-6,
    cache_read_input_token_cost: 0.125e-6,
  },
  "gpt-5": {
    input_cost_per_token: 1.25e-6,
    output_cost_per_token: 10e-6,
    cache_read_input_token_cost: 0.125e-6,
  },
  "gpt-5-codex": {
    input_cost_per_token: 1.25e-6,
    output_cost_per_token: 10e-6,
    cache_read_input_token_cost: 0.125e-6,
  },
  "gpt-5.1-codex-mini": {
    input_cost_per_token: 0.25e-6,
    output_cost_per_token: 2e-6,
    cache_read_input_token_cost: 0.025e-6,
  },
};

export class LiteLLMFetcher {
  /** Local estimates only. Skip network, disk caches and status reporting. */
  static forReadOnlyEstimate(): LiteLLMFetcher {
    const fetcher = new LiteLLMFetcher(true);
    fetcher.cache = new Map(Object.entries(FALLBACK_PRICES));
    return fetcher;
  }

  private cache: Map<string, ModelPricing> | null = null;
  private inFlight: Promise<Map<string, ModelPricing>> | null = null;
  // Memoisiert das Lookup-Ergebnis je Modellname (inkl. negativer Treffer als
  // `null`), damit der lineare Fuzzy-Scan über die große Preis-Map nicht pro
  // Event erneut läuft. Die Preisdaten sind pro Prozesslauf stabil.
  private readonly lookupCache = new Map<string, ModelPricing | null>();

  constructor(private readonly offlineMode: boolean = false) {}

  async getModelPricing(modelName: string): Promise<ModelPricing | null> {
    const cached = this.lookupCache.get(modelName);
    if (cached !== undefined) return cached;
    const map = await this.getPricingMap();
    const result = this.lookup(modelName, map);
    this.lookupCache.set(modelName, result);
    return result;
  }

  private async getPricingMap(): Promise<Map<string, ModelPricing>> {
    if (this.cache) return this.cache;
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.loadPricingMap().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async loadPricingMap(): Promise<Map<string, ModelPricing>> {
    if (this.offlineMode) {
      this.cache = new Map(Object.entries(FALLBACK_PRICES));
      recordDataSourceStatus("litellm", { ok: true, source: "offline", at: new Date().toISOString(), detail: `${this.cache.size} fallback models` });
      return this.cache;
    }
    try {
      const response = await httpFetch(LITELLM_PRICING_SOURCE, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const json = (await response.json()) as Record<string, unknown>;
      await persistLiteLLMPriceFile(json);
      this.cache = buildPricingMap(json);
      if (recordDataSourceStatus("litellm", { ok: true, source: "live", at: new Date().toISOString(), detail: `${this.cache.size} models` })) {
        log.info(`LiteLLM pricing loaded (${this.cache.size} models)`);
      }
    } catch (err) {
      this.cache = new Map(Object.entries(FALLBACK_PRICES));
      const msg = err instanceof Error ? err.message : String(err);
      if (recordDataSourceStatus("litellm", { ok: false, source: "fallback", at: new Date().toISOString(), detail: `${this.cache.size} fallback models`, error: msg })) {
        log.warn(`LiteLLM pricing fetch failed, using ${this.cache.size} fallback prices: ${msg}`);
      }
    }
    return this.cache;
  }

  private lookup(modelName: string, pricing: Map<string, ModelPricing>): ModelPricing | null {
    if (pricing.has(modelName)) return pricing.get(modelName)!;
    const lower = modelName.trim().toLowerCase();
    if (/^(?:local|ollama|ollama_chat|lmstudio|lm_studio|llamacpp|vllm)\/|\.gguf$|[-:]i?q[2-8](?:[_-][0-9kmsl]+)*$/.test(lower)) return null;
    if (pricing.has(lower)) return pricing.get(lower)!;
    const snapshot = lower.replace(/^openai\//, "").replace(/^(gpt-5\.[45](?:-pro)?)-20\d\d-\d\d-\d\d$/, "$1");
    if (/^gpt-5\.[45](?:-pro)?$/.test(snapshot) && pricing.has(snapshot)) return pricing.get(snapshot)!;
    const [route, id] = lower.split("/");
    const key = modelFamilyKey(id && lower === route + "/" + id && nativeRoutes(id).includes(route) ? id : lower);
    if (Object.hasOwn(STANDARD_RATES, key)) return pricing.get(key)!;
    for (const prefix of ["openai/", "azure/", "openrouter/openai/", "anthropic/", "claude-3-5-", "claude-3-", "claude-"]) {
      const key = `${prefix}${modelName}`;
      if (pricing.has(key)) return pricing.get(key)!;
    }
    if (lower.length < 5) return null;
    const matches: ModelPricing[] = [];
    for (const [key, value] of pricing) {
      if (value === STANDARD_RATES[key]) continue;
      const k = key.toLowerCase();
      if (containsSameVersion(lower, k) || containsSameVersion(k, lower)) matches.push(value);
    }
    if (matches.length === 1) return matches[0];
    return null;
  }
}

/**
 * A version segment ("-8", ".1") directly after a matched name. A date stamp
 * ("-20251001") or a variant ("-codex") does not count.
 */
const VERSION_CONTINUATION = /^[-.]\d{1,2}(?!\d)/;

/**
 * True when `outer` contains `inner` and does not continue it with another
 * version number, so "claude-opus-4-8" never resolves to "claude-opus-4".
 */
function containsSameVersion(outer: string, inner: string): boolean {
  const index = outer.indexOf(inner);
  return index >= 0 && !VERSION_CONTINUATION.test(outer.slice(index + inner.length));
}

async function persistLiteLLMPriceFile(json: Record<string, unknown>): Promise<void> {
  try {
    const filePath = getLiteLLMModelPricesPath();
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, JSON.stringify(json, null, 2), "utf8");
  } catch (err) {
    log.warn(`LiteLLM pricing cache write failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function buildPricingMap(json: Record<string, unknown>): Map<string, ModelPricing> {
  const map = new Map<string, ModelPricing>();
  for (const [key, value] of Object.entries(json)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      map.set(key, value as ModelPricing);
    }
  }
  for (const [key, value] of Object.entries(FALLBACK_PRICES)) {
    if (map.has(key)) continue;
    const liveKey = Object.hasOwn(STANDARD_RATES, key)
      ? nativeRoutes(key).map(route => route + "/" + key).find(candidate => map.has(candidate))
      : undefined;
    map.set(key, liveKey ? map.get(liveKey)! : value);
  }
  return map;
}

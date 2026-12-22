import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/config/settings";
import { buildModelsData } from "../src/main/modelsData";
import { fromClaudeEntries, fromCodexEvents } from "../src/portable/eventAdapters";
import { PortableUsageStore } from "../src/portable/usageStore";

const settings = { ...defaultSettings, pricingOfflineMode: true };
const benchmarksFile = path.join(__dirname, "..", "src", "config", "model-benchmarks.json");

describe("buildModelsData portable aggregation", () => {
  it("matches qualified model names without inventing missing coding scores", async () => {
    // Keep alias checks independent of changing coverage in the bundled snapshot.
    const benchmarksFile = path.join(os.homedir(), "alias-benchmarks.json");
    fs.writeFileSync(benchmarksFile, JSON.stringify({ indexes: {
      intelligence: { scores: {
        "qwen4-35b-a3b": 24, "gemini-4-neon": 61, "glm-5.4": 39, "deepseek-v4.1-flash-1017": 31, "qwen3.8-max": 34,
      } },
      codingAgent: { scores: { "gemini-4-neon": 59, "qwen3.8-max-0803": 33, "deepseek-v4.1-flash-1017": 37 } },
    } }));
    const models = [
      "Qwen/Qwen4-35B-A3B", "qwen4-35b", "google/gemini-4-neon", "qwen4-35b-custom",
      "lmstudio/Qwen4-35B-A3B-Q4_K_M.gguf", "ollama/qwen4:35b", "Qwen 4 35B",
      "qwen3.8-max", "dashscope/qwen3.8-max-0902", "qwen3.8-max-2026-09-02", "qwen3.8-max-1201",
      "openrouter/z-ai/glm-5.4", "deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1017", "dashscope/qwen3.8-max-0803",
    ];
    const usageEvents = fromCodexEvents(models.map(model => ({
      timestamp: "2026-01-02T08:00:00.000Z", model, isFallback: false, session: model, directory: ".",
      inputTokens: 20, cachedInputTokens: 4, outputTokens: 5, reasoningOutputTokens: 2, totalTokens: 25, costUSD: .8,
    })));
    const data = await buildModelsData({ settings, usageEvents, benchmarksFile });
    expect(models.map(model => data.benchmarks[model])).toEqual([
      24, 24, 61, undefined, 24, 24, 24, 34, 34, 34, undefined, 39, 31, undefined,
    ]);
    expect(models.map(model => data.benchmarkIndexes.codingAgent.scores[model])).toEqual([
      undefined, undefined, 59, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 37, 33,
    ]);
  });

  it("reads an explicitly bounded portable range and never needs provider history", async () => {
    const store = new PortableUsageStore("unused");
    const read = vi.spyOn(store, "readDaily").mockResolvedValue([]);
    await buildModelsData({ settings, usageStore: store, usageRange: { since: "2026-01-01T00:00:00.000Z", until: "2026-01-31T23:59:59.999Z" }, benchmarksFile });
    expect(read).toHaveBeenCalledWith(Intl.DateTimeFormat().resolvedOptions().timeZone, { since: "2026-01-01T00:00:00.000Z", until: "2026-01-31T23:59:59.999Z" });
  });

  it("keeps unknown usage visible while normalizing model names", async () => {
    const usageEvents = [
      ...fromClaudeEntries([
        { provider: "claude" as const, timestamp: "2026-01-03T08:00:00.000Z", model: "claude-haiku-4-5-20251001", project: "p", session: "s", inputTokens: 10, outputTokens: 2, cacheCreationTokens: 1, cacheReadTokens: 3, costUSD: .4 },
        { provider: "claude" as const, timestamp: "2026-01-03T09:00:00.000Z", model: "claude-haiku-4-5", project: "p", session: "s", inputTokens: 5, outputTokens: 1, cacheCreationTokens: 0, cacheReadTokens: 2, costUSD: .1 },
        { provider: "claude" as const, timestamp: "2026-01-01T09:00:00.000Z", model: "unknown", project: "p", session: "s", inputTokens: 999, outputTokens: 1, cacheCreationTokens: 0, cacheReadTokens: 0 },
      ]),
      ...fromCodexEvents([{ timestamp: "2026-01-02T08:00:00.000Z", model: "gpt-5.5", isFallback: false, session: "x", directory: ".", inputTokens: 20, cachedInputTokens: 4, outputTokens: 5, reasoningOutputTokens: 2, totalTokens: 25, costUSD: .8 }]),
    ];
    const data = await buildModelsData({ settings, usageEvents, benchmarksFile, timeZone: "UTC" });
    expect(data.days.map(({ date, provider, model }) => ({ date, provider, model }))).toEqual([
      { date: "2026-01-01", provider: "claude", model: "Unknown model" },
      { date: "2026-01-02", provider: "codex", model: "gpt-5.5" },
      { date: "2026-01-03", provider: "claude", model: "claude-haiku-4-5" },
    ]);
    expect(data.days[0].totalTokens).toBe(1000);
    expect(data.days[2]).toMatchObject({ inputTokens: 15, outputTokens: 3, cacheCreationTokens: 1, cacheReadTokens: 5, costUSD: .5 });
  });

  it("uses the same Vienna day as History at DST and year boundaries", async () => {
    const usageEvents = fromCodexEvents(["2026-03-29T22:15:00Z", "2026-12-31T23:15:00Z"].map(timestamp => ({
      timestamp, model: "gpt-5.5", isFallback: false, session: "s", directory: ".",
      inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, reasoningOutputTokens: 0, totalTokens: 2,
    })));
    const data = await buildModelsData({ settings, usageEvents, benchmarksFile, timeZone: "Europe/Vienna" });
    expect(data.days.map(row => row.date)).toEqual(["2026-03-30", "2027-01-01"]);
  });

  it("uses stored authoritative cost components and does not recalculate event cost", async () => {
    const usageEvents = fromClaudeEntries([{ provider: "claude", timestamp: "2026-01-01T00:00:00.000Z", model: "claude-haiku-4-5", project: "p", session: "s", inputTokens: 1_000_000, outputTokens: 1_000_000, cacheCreationTokens: 0, cacheReadTokens: 0, costUSD: 7, inputCostUSD: 1, outputCostUSD: 6 }]);
    const data = await buildModelsData({ settings, usageEvents, benchmarksFile });
    expect(data.days[0]).toMatchObject({ costUSD: 7, inputCostUSD: 1, outputCostUSD: 6 });
  });

  it("keeps cost-only reconciliation deltas and hides only truly neutral markers", async () => {
    const base = fromClaudeEntries([{ provider: "claude", timestamp: "2026-01-01T00:00:00.000Z", model: "claude-haiku-4-5", project: "p", session: "s", inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 }])[0];
    const target = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, reasoningOutputTokens: 0, costUSD: 0, inputCostUSD: 0, outputCostUSD: 0, cacheCreationCostUSD: 0, cacheReadCostUSD: 0 };
    const data = await buildModelsData({ settings, benchmarksFile, usageEvents: [
      { ...base, id: "cost-delta", source: "legacy-reconciliation", synthetic: true, costUSD: 2.5, legacyTarget: target },
      { ...base, id: "neutral", source: "legacy-reconciliation", synthetic: true, costUSD: 0, legacyTarget: target },
    ] });
    expect(data.days).toHaveLength(1);
    expect(data.days[0]).toMatchObject({ date: "2026-01-01", model: "claude-haiku-4-5", costUSD: 2.5 });
  });

  it("derives available model pricing metadata from stored components without LiteLLM I/O", async () => {
    const usageEvents = fromClaudeEntries([{ provider: "claude", timestamp: "2026-01-01T00:00:00.000Z", model: "claude-haiku-4-5", project: "p", session: "s", inputTokens: 1_000_000, outputTokens: 1, cacheCreationTokens: 0, cacheReadTokens: 500_000, inputCostUSD: .8, cacheReadCostUSD: .04, costUSD: .84 }]);
    const data = await buildModelsData({ settings, usageEvents, benchmarksFile });
    expect(data.benchmarks).toEqual(data.benchmarkIndexes.intelligence.scores);
    expect(data.benchmarks).toEqual(JSON.parse(fs.readFileSync(benchmarksFile, "utf8")).indexes.intelligence.scores);
    expect(Object.keys(data.benchmarkIndexes).sort()).toEqual(["codingAgent", "intelligence"]);
    expect(data.pricing["claude-haiku-4-5"].inputPerMTok).toBeCloseTo(.8);
    expect(data.pricing["claude-haiku-4-5"].cacheReadPerMTok).toBeCloseTo(.08);
    expect(fs.readFileSync(path.join(__dirname, "..", "src", "main", "modelsData.ts"), "utf8")).not.toContain("LiteLLMFetcher");
  });

  it("leaves unit pricing unavailable when portable components are absent", async () => {
    const usageEvents = fromClaudeEntries([{ provider: "claude", timestamp: "2026-01-01T00:00:00.000Z", model: "componentless", project: "p", session: "s", inputTokens: 100, outputTokens: 1, cacheCreationTokens: 0, cacheReadTokens: 0, costUSD: 1 }]);
    const data = await buildModelsData({ settings, usageEvents, benchmarksFile });
    expect(data.pricing.componentless).toBeUndefined();
  });

  it("suppresses model pricing when cache-read tokens lack a stored cache cost", async () => {
    const usageEvents = fromClaudeEntries([{ provider: "claude", timestamp: "2026-01-01T00:00:00.000Z", model: "partial", project: "p", session: "s", inputTokens: 1_000_000, outputTokens: 1, cacheCreationTokens: 0, cacheReadTokens: 500_000, inputCostUSD: 1, costUSD: 1 }]);
    const data = await buildModelsData({ settings, usageEvents, benchmarksFile });
    expect(data.pricing.partial).toBeUndefined();
  });

  it("preserves an explicitly stored free cache-read rate", async () => {
    const usageEvents = fromClaudeEntries([{ provider: "claude", timestamp: "2026-01-01T00:00:00.000Z", model: "free-cache", project: "p", session: "s", inputTokens: 1_000_000, outputTokens: 1, cacheCreationTokens: 0, cacheReadTokens: 500_000, inputCostUSD: 1, cacheReadCostUSD: 0, costUSD: 1 }]);
    const data = await buildModelsData({ settings, usageEvents, benchmarksFile });
    expect(data.pricing["free-cache"]).toEqual({ inputPerMTok: 1, cacheReadPerMTok: 0 });
  });

  it("returns empty benchmarks for a missing file", async () => {
    const data = await buildModelsData({ settings, usageEvents: [], benchmarksFile: path.join(__dirname, "missing.json") });
    expect(data.benchmarks).toEqual({});
    expect(data.benchmarksAsOf).toBe("");
  });
});

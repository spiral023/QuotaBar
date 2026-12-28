import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enrichPortableEventCosts } from "../src/portable/costEnrichment";
import { aggregateDaily } from "../src/portable/dailyRollups";
import { generateUsageReport } from "../src/reports/reportService";
import { fromClaudeEntries, toClaudeEntries } from "../src/portable/eventAdapters";
import type { PortableUsageEvent as Event } from "../src/portable/types";
import { validatePortableEventForArchive } from "../src/portable/usageEventCodec";
import { HistoricalPricingResolver } from "../src/pricing/historical-pricing-resolver";
import { readClaudeUsageEntriesFromFiles } from "../src/pricing/jsonl-reader";
import { explainPrices, readPriceDetails } from "../src/reports/priceDetails";
import { readUsageWithoutRecovery, summarizeUsage } from "../src/reports/readOnlyUsage";
import { runReadOnlyCommand } from "../src/reports/command";

const rates = { input_cost_per_token: 3e-6, output_cost_per_token: 15e-6, cache_read_input_token_cost: 0.3e-6 };
const day = "2026-03-04";
const timestamp = day + "T10:00:00.000Z";
const filter = { since: day, until: day, timezone: "UTC", provider: "all" } as const;
const event = (overrides: Partial<Event> = {}): Event => ({
  schemaVersion: 1, provider: "claude", id: "a".repeat(64), source: "claude-log",
  sessionKey: "b".repeat(64), occurredAt: timestamp, model: "claude-sonnet-4-6", synthetic: false,
  inputTokens: 100000, outputTokens: 20000, cacheReadTokens: 0, cacheCreationTokens: 0, reasoningOutputTokens: 0,
  ...overrides,
});

let root: string, file: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "quotabar-price-check-"));
  await fs.mkdir(path.join(root, "events"));
  file = path.join(root, "events", "2026-03.jsonl");
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

describe("price evidence and read-only comparisons", () => {
  it("explains the $0.43 vs $0.60 case without persisting an override or exposing identities", async () => {
    const source = path.join(root, "fixture.jsonl");
    await fs.writeFile(source, JSON.stringify({
      timestamp, sessionId: "private-name", cwd: "C:/person/internal", costUSD: 0.43,
      message: { id: "private-request", model: "claude-sonnet-4-6", usage: { input_tokens: 100000, output_tokens: 20000 } },
    }));
    const historyPath = path.join(root, "pricing.json");
    const resolver = new HistoricalPricingResolver({ getModelPricing: async () => rates }, {
      historyPath, now: () => new Date("2026-01-01T00:00:00Z"),
    });
    const parsed = fromClaudeEntries(await readClaudeUsageEntriesFromFiles([{ file: source, baseDir: root }]));
    const [item] = await enrichPortableEventCosts(parsed, resolver, "standard");
    expect(item.priceOrigin).toBe("recorded");
    expect(toClaudeEntries([validatePortableEventForArchive(item)])[0].priceOrigin).toBe("recorded");
    await fs.writeFile(file, JSON.stringify(item) + "\n");
    const snapshot = () => Promise.all([file, historyPath].map(async name => [
      (await fs.stat(name, { bigint: true })).mtimeNs, await fs.readFile(name, "utf8"),
    ]));
    const before = await snapshot();
    const details = await readPriceDetails(filter, "original", root, historyPath);
    expect(details).toMatchObject({ events: 1, knownUSD: 0.43, missing: 0, incomplete: 0, comparable: 1 });
    expect(details.comparisonUSD).toBeCloseTo(0.60);
    expect(details.differenceUSD).toBeCloseTo(0.17);
    expect(details.rows[0]).toMatchObject({ source: "recorded", comparison: "verified", rates: { input: 3, output: 15 } });
    expect(JSON.stringify(details)).not.toMatch(/private|internal|person|[a-f0-9]{64}/);
    expect(await snapshot()).toEqual(before);
    expect(await fs.readdir(root)).toEqual(["events", "fixture.jsonl", "pricing.json"]);
  });

  it("distinguishes recorded zero, unknown legacy provenance, partial input and missing prices", async () => {
    const items = [
      event({ costUSD: 0, pricingVersion: "recorded-zero" }),
      event({ costUSD: 0.12 }),
      event({ outputCostUSD: 0.04 }),
      event({ provider: "codex", source: "codex-log", model: "codex-auto-review", costUSD: 0, pricingVersion: "unpriced-model" }),
      event({ model: "no-such-model" }),
    ];
    const saved = structuredClone(items);
    const result = await explainPrices(items, "bundled");
    expect(result).toMatchObject({ events: 5, knownUSD: 0.16, incomplete: 1, missing: 2, comparable: 2 });
    expect(result.rows.map(row => row.source).sort()).toEqual(["incomplete", "missing", "missing", "recorded", "unknown"]);
    expect(result.rows.find(row => row.source === "incomplete")).toMatchObject({ uncoveredInputTokens: 100000 });
    expect(result.rows.find(row => row.model === "codex-auto-review")).toMatchObject({
      calculatedModel: null, comparisonUSD: null, differenceUSD: null,
    });
    expect(items).toEqual(saved);
  });

  it("uses the same exclusive input and cache coverage for hourly, daily and model-level reports", async () => {
    const base = event({ provider: "codex", source: "codex-log", model: "gpt-5",
      modelOrigin: "reported", inputTokens: 0, outputTokens: 0, cacheReadTokens: 140 });
    for (const [part, incomplete] of [[{ cacheReadCostUSD: 0.02 }, false], [{ inputCostUSD: 0.01 }, true]] as const) {
      const row = { ...base, ...part };
      const details = await explainPrices([row], "bundled");
      const [daily] = aggregateDaily([row], "UTC");
      expect(!!details.incomplete).toBe(incomplete);
      for (const item of [row, daily.reportEvent]) {
        const report = await generateUsageReport({ ...filter, type: item === row ? "hourly" : "daily",
          source: "portable" }, { usageEvents: [item] });
        expect(!!report.rows[0].partialPricing).toBe(incomplete);
        expect(report.rows[0].costUSD).toBe(details.knownUSD);
        expect(report.rows[0].isFallback).toBe(false);
      }
    }
  });

  it("keeps era, model inference, tier source and cache lifetimes visible", async () => {
    const resolver = new HistoricalPricingResolver({ getModelPricing: async () => rates }, {
      historyPath: path.join(root, "rates.json"), now: () => new Date("2026-03-05T00:00:00Z"),
    });
    const items = await enrichPortableEventCosts([
      event({ cacheCreationTokens: 250, cacheCreation1hTokens: 150 }),
      event({ occurredAt: "2026-03-06T00:00:00.000Z", cacheCreationTokens: 100 }),
      event({ provider: "codex", source: "codex-log", model: "gpt-5.3-codex", modelOrigin: "context",
        pricingVersion: "pending;via=profile;speed=fast" }),
    ], resolver, "standard");
    expect(items.map(row => row.priceOrigin)).toEqual(["fallback", "historical", "estimated"]);
    const result = await explainPrices(items, "original", new Map(items.map(item => [item.pricingVersion!.split(";")[0], rates])));
    expect(result.rows.find(row => row.source === "fallback")).toMatchObject({
      cache5m: 100, cache1h: 150, cacheUnknown: 0, tierOrigin: "default",
    });
    expect(result.rows.find(row => row.source === "historical")).toMatchObject({ cacheUnknown: 100, cache5m: 0 });
    expect(result.rows.find(row => row.source === "estimated")).toMatchObject({
      model: "gpt-5.3-codex", calculatedModel: "gpt-5.2-codex", modelOrigin: "context", tier: "fast", tierOrigin: "profile",
    });
    for (const bad of [{ priceOrigin: "made-up" }, { modelOrigin: {} }, { tierOrigin: "path" }, { priceOrigin: "recorded", costUSD: undefined }]) {
      expect(() => validatePortableEventForArchive({ ...items[0], ...bad })).toThrow();
    }
  });

  it("never substitutes zero for an unavailable rate or fabricates a comparison baseline", async () => {
    const item = event({ costUSD: 0.1, pricingVersion: "litellm:old" });
    const partialRate = new Map([["litellm:old", { input_cost_per_token: 1e-6 }]]);
    expect(await explainPrices([item], "original", partialRate)).toMatchObject({
      knownUSD: 0.1, comparisonUSD: null, differenceUSD: null, comparable: 0,
    });
    const missing = await explainPrices([event()], "bundled");
    expect(missing.comparisonUSD).toBeGreaterThan(0);
    expect(missing.differenceUSD).toBeNull();
    expect(missing.comparable).toBe(0);
  });

  it("respects calendar boundaries, provider and opaque project selection even with stale or damaged rates", async () => {
    const projectId = "e".repeat(64);
    const items = [
      event({ occurredAt: "2026-03-03T23:15:00.000Z", projectId, projectName: "api", costUSD: 0.1 }),
      event({ id: "c".repeat(64), projectName: "api", costUSD: 0.2 }),
      event({ id: "d".repeat(64), provider: "codex", source: "codex-log", projectId, projectName: "api", costUSD: 0.4 }),
    ];
    await fs.writeFile(file, items.map(item => JSON.stringify(item)).join("\n"));
    const history = path.join(root, "bad.json");
    await fs.writeFile(history, "{");
    const result = await readPriceDetails({ ...filter, timezone: "Europe/Vienna", provider: "claude", projectName: "id/" + projectId },
      "original", root, history);
    expect(result).toMatchObject({ events: 1, knownUSD: 0.1, comparisonUSD: null });
    expect((await readPriceDetails({ ...filter, projectName: null }, "original", root, history)).events).toBe(0);
    expect(await fs.readFile(history, "utf8")).toBe("{");
  });
});

describe("read-only partitions", () => {
  it.each([false, true])("deduplicates across months and orders records before tallying (reverse=%s)", async reverse => {
    const earlier = event({ costUSD: 0.43 });
    const extra = event({ id: "c".repeat(64), costUSD: 0.12 });
    const march = [earlier, extra];
    if (reverse) march.reverse();
    const april = [
      { ...earlier, occurredAt: "2026-04-04T00:00:00.000Z", costUSD: 100 },
      { ...earlier, id: "f".repeat(64), occurredAt: "2026-04-04T11:00:00.000Z", costUSD: 0.2 },
    ];
    const save = (target: string, rows: Event[]) => fs.writeFile(target, rows.map(row => JSON.stringify(row)).join("\n"));
    await save(file, march);
    await save(path.join(root, "events", "2026-04.jsonl"), april);
    const canonical = await readUsageWithoutRecovery(root);
    expect(canonical).toEqual([earlier, extra, april[1]]);
    const range = { ...filter, until: "2026-04-04" };
    const details = await readPriceDetails(range, "bundled", root);
    expect(details).toEqual(await explainPrices(canonical, "bundled"));
    expect(details.events).toBe(3);
    const report = JSON.parse(await runReadOnlyCommand(["--report", "--timezone", "UTC"], { usageDir: root }));
    expect(report.rows).toHaveLength(2);
    expect(report.totals.costUSD).toBeCloseTo(0.75);
    expect(report.totals.totalTokens).toBe(360000);
  });

  it.each([true, false])("preserves the canonical winner for a late arrival across batches (nearby=%s)", async nearby => {
    const count = 8200;
    const early = nearby ? 8180 : 0;
    const rows = Array.from({ length: count }, (_, n) =>
      event({ id: String(n), occurredAt: new Date(Date.parse(timestamp) + n * 1000).toISOString(), costUSD: 1 }));
    // This earlier copy replaces an entry even when the latter has already been aggregated.
    rows.push({ ...rows[early], occurredAt: new Date(Date.parse(rows[early].occurredAt) - 500).toISOString(), costUSD: 4 });
    const text = rows.map(row => JSON.stringify(row)).join("\n");
    await fs.writeFile(file, text);
    const details = await readPriceDetails(filter, "bundled", root);
    expect(details).toMatchObject({ events: count, knownUSD: count + 3 });
    const report = JSON.parse(await runReadOnlyCommand(["--report", "--timezone", "UTC"], { usageDir: root }));
    expect(report.totals).toMatchObject({ costUSD: count + 3, totalTokens: 120000 * count });
    expect(await fs.readFile(file, "utf8")).toBe(text);
  }, 15000);

  it("discards provisional results if a partition changes, including during an asynchronous read", async () => {
    await fs.writeFile(file, JSON.stringify(event()) + "\n");
    const result = summarizeUsage(root, {}, () => ({
      async add() { await fs.appendFile(file, "\n"); },
      result() { throw new Error("Unstable totals returned"); },
    }));
    await expect(result).rejects.toThrow("History changed during the read");
  });

  it("fails closed on a pending journal even if the partition folder is missing", async () => {
    await fs.rmdir(path.join(root, "events"));
    expect(await readUsageWithoutRecovery(root)).toEqual([]);
    const journal = path.join(root, "pending-store-transaction.json");
    await fs.writeFile(journal, "preserve");
    await expect(readPriceDetails(filter, "bundled", root)).rejects.toThrow("Pending transaction");
    expect(await fs.readdir(root)).toEqual(["pending-store-transaction.json"]);
  });

  it("never creates, repairs or removes files, including on errors", async () => {
    const empty = path.join(root, "absent");
    expect(await readUsageWithoutRecovery(empty)).toEqual([]);
    await expect(fs.stat(empty)).rejects.toMatchObject({ code: "ENOENT" });
    const journal = path.join(root, "pending-store-transaction.json");
    await fs.writeFile(file, JSON.stringify(event()));
    await fs.writeFile(journal, "preserve");
    await expect(readUsageWithoutRecovery(root)).rejects.toThrow();
    expect(await fs.readFile(journal, "utf8")).toBe("preserve");
    expect(await fs.readFile(file, "utf8")).toBe(JSON.stringify(event()));
  });
  it("deduplicates and fails closed on damaged or misfiled records", async () => {
    const text = JSON.stringify(event());
    await fs.writeFile(file, text + "\r\n" + text + "\n");
    expect(await readUsageWithoutRecovery(root)).toEqual([event()]);
    for (const bad of ["{", JSON.stringify(event({ occurredAt: "2025-03-04T00:00:00.000Z" }))]) {
      await fs.writeFile(file, text + "\n" + bad);
      await expect(readUsageWithoutRecovery(root)).rejects.toThrow();
      expect(await fs.readFile(file, "utf8")).toBe(text + "\n" + bad);
    }
  });
});

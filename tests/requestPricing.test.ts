import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enrichPortableEventCosts } from "../src/portable/costEnrichment";
import { fromClaudeEntries, fromCodexEvents, toClaudeEntries } from "../src/portable/eventAdapters";
import { validatePortableEventForArchive, sanitizePortableEvent } from "../src/portable/usageEventCodec";
import { calculateCodexUsageCost } from "../src/pricing/codex-cost-calculator";
import { readCodexTokensFromFilesStrict, readCodexTokensForPeriod } from "../src/pricing/codex-log-reader";
import { codexBreakdown } from "../src/pricing/codex-pricing";
import { parseCodexProfile } from "../src/pricing/codex-profile";
import { calculateCostBreakdown, sumBreakdown, type ModelPricing } from "../src/pricing/cost-calculator";
import { HistoricalPricingResolver, inspectPricingHistory } from "../src/pricing/historical-pricing-resolver";
import { readClaudeUsageEntriesFromFilesStrict } from "../src/pricing/jsonl-reader";
import { LiteLLMFetcher } from "../src/pricing/litellm-fetcher";
import { reviewUsage } from "../src/portable/usageReview";
import { PortableUsageStore } from "../src/portable/usageStore";
import { ingestPortableUsage } from "../src/portable/ingestion";

const timestamp = "2026-12-01T12:00:00.000Z";
const claude = "claude-sonnet-4-6";
const gpt = "gpt-5.4";
const sonnet = { input_cost_per_token: 3e-6, output_cost_per_token: 15e-6,
  cache_creation_input_token_cost: 3.75e-6, cache_read_input_token_cost: 0.3e-6 };
const rates = { input_cost_per_token: 2.5e-6, output_cost_per_token: 15e-6, cache_read_input_token_cost: 0.25e-6 };
const resolver = (pricing: ModelPricing) => ({
  getModelPricingBatch: async (_model: string, dates: readonly string[]) => dates.map(() => ({ pricing, pricingVersion: "fixture" })),
});
const split = (short: number, long: number) => ({ ephemeral_5m_input_tokens: short, ephemeral_1h_input_tokens: long });
const message = (usage: unknown, extra: Record<string, unknown> = {}) => ({
  type: "assistant", sessionId: "parent", timestamp, message: { id: "m", model: claude, usage }, ...extra,
});
const entries = (...rows: unknown[]) => readClaudeUsageEntriesFromFilesStrict([{ file: "s.jsonl", baseDir: "." }], undefined, {
  createReadStream: () => Readable.from(rows.map(row => JSON.stringify(row) + "\n")),
});
const headless = { type: "result", model: gpt, timestamp, usage: { input_tokens: 1000, output_tokens: 10 } };
let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), "quota-rates-")); });
afterEach(async () => { await rm(root, { force: true, recursive: true }); });

describe("cache lifetime and stored usage", () => {
  it.each([
    [100000, 0, 0.375], [0, 100000, 0.6], [40000, 60000, 0.51],
  ])("prices %i short and %i hour writes once", async (short, hour, expected) => {
    const records = await entries(message({ cache_creation_input_tokens: 100000, cache_creation: split(short, hour) }));
    const [event] = fromClaudeEntries(records);
    expect(event.cacheCreation1hTokens).toBe(hour);
    expect(event.cacheCreationTokens).toBe(100000);
    const [priced] = await enrichPortableEventCosts([event], resolver(sonnet), "standard");
    expect(priced.costUSD).toBeCloseTo(expected, 12);
    expect(priced.cacheCreationCostUSD).toBeCloseTo(expected, 12);
    const [restored] = toClaudeEntries([validatePortableEventForArchive(JSON.parse(JSON.stringify(priced)))]);
    expect(restored).toMatchObject({ cacheCreationTokens: 100000, cacheCreation1hTokens: hour });
    expect(fromClaudeEntries([restored])[0]).toEqual(priced);
  });

  it.each([0, 0.43])("preserves a recorded cost of %f with or without matching rates", async costUSD => {
    const records = await entries(message({ cache_creation: split(0, 100000) }, { costUSD }));
    const [event] = fromClaudeEntries(records);
    const [priced] = await enrichPortableEventCosts([event], resolver(sonnet), "standard");
    expect(priced.costUSD).toBe(costUSD);
    expect(priced.cacheCreationCostUSD).toBeCloseTo(costUSD, 12);
    expect((await enrichPortableEventCosts([event], { getModelPricingBatch: async () => [null] }, "standard"))[0].costUSD).toBe(costUSD);
  });

  it("reconciles message iterations, ignores advisor writes in the parent and honors an explicit zero", async () => {
    const usage = { cache_creation_input_tokens: 100, cache_creation: split(40, 0), iterations: [
      { type: "message", cache_creation: split(40, 0) },
      { type: "advisor_message", model: "claude-opus-4-6", cache_creation: split(0, 80) },
      { type: "message", cache_creation: split(0, 60) },
    ] };
    const [parent, advisor] = await entries(message(usage));
    expect(parent).toMatchObject({ cacheCreationTokens: 100, cacheCreation1hTokens: 60 });
    expect(advisor).toMatchObject({ cacheCreationTokens: 80, cacheCreation1hTokens: 80 });
    expect((await entries(message({ ...usage, cache_creation_input_tokens: 0 })))[0].cacheCreationTokens).toBe(0);
    expect((await entries(message({ iterations: usage.iterations })))[0]).toMatchObject({ cacheCreationTokens: 100, cacheCreation1hTokens: 60 });
  });

  it("keeps an unknown split distinct from known short writes and rejects out-of-range subsets", async () => {
    for (const cache_creation of [undefined, split(2, 1), split(-1, 11), split(0.5, 9.5), split(0, 11)]) {
      const [event] = fromClaudeEntries(await entries(message({ cache_creation_input_tokens: 10, cache_creation })));
      expect(event).not.toHaveProperty("cacheCreation1hTokens");
      expect(event.cacheCreationTokens).toBe(10);
      expect(validatePortableEventForArchive(event)).toEqual(event);
      for (const value of [-1, 0.5, 11, "10", NaN]) expect(sanitizePortableEvent({ ...event, cacheCreation1hTokens: value }).problem).toBeDefined();
    }
  });

  it("counts a nested SDK copy once even when the child is encountered first and retains missing-parent usage", async () => {
    const parent = message({ input_tokens: 100, output_tokens: 10 });
    const copy = { ...parent, sessionId: "child", forkedFrom: { sessionId: "parent", messageUuid: "original" } };
    const nested = { type: "progress", data: { message: copy } };
    const own = message({ input_tokens: 20, output_tokens: 4 }, { sessionId: "child" });
    for (const records of [[copy, own, parent], [parent, nested, own], [nested, own]]) {
      const result = await entries(...records);
      expect(result.map(event => event.inputTokens).sort((a,b) => a-b)).toEqual([20, 100]);
      expect(result.reduce((sum, event) => sum + event.inputTokens + event.outputTokens, 0)).toBe(134);
    }
    for (const marker of [{}, {sessionId: "child"}, {sessionId: 123}, {sessionId: " "}]) {
      expect(await entries(parent, { ...copy, forkedFrom: marker })).toHaveLength(2);
    }
  });

  it("chooses the direct source and its richer split across separate files in either discovery order", async () => {
    const projects = path.join(root, "projects");
    const usageDir = path.join(root, "usage");
    await mkdir(projects);
    const plain = { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 50 };
    const save = (name: string, value: unknown) => writeFile(path.join(projects, name + ".jsonl"), JSON.stringify(value) + "\n");
    await save("a", message({ ...plain, output_tokens: 20 }, { sessionId: "child", forkedFrom: { sessionId: "parent" } }));
    await save("b", message(plain));
    await save("z", message({ ...plain, cache_creation: split(40, 10) }));
    const store = new PortableUsageStore(usageDir);
    const options = { store, claudeProjectsDirs: [projects], codexSessionsDirs: [] };
    expect(await ingestPortableUsage(options)).toMatchObject({ inserted: 1, errors: [] });
    expect(await store.read()).toMatchObject([{ outputTokens: 1, cacheCreationTokens: 50, cacheCreation1hTokens: 10 }]);
    await save("a", message({ ...plain, output_tokens: 200 }, { sessionId: "child", forkedFrom: { sessionId: "parent" } }));
    expect(await ingestPortableUsage(options)).toMatchObject({ inserted: 0, updated: 0, errors: [] });
    expect(await store.read()).toMatchObject([{ outputTokens: 1, cacheCreation1hTokens: 10 }]);
  });

  it("persists one-hour data in an epoch and leaves a historical partition and price history byte-exact during review", async () => {
    const priceHistory = path.join(root, "rates.json");
    const pricing = { ...sonnet, cache_creation_input_token_cost_above_1hr: 8e-6, input_cost_per_token_above_272k_tokens: 4e-6 };
    const live = new HistoricalPricingResolver({ getModelPricing: async () => pricing }, { historyPath: priceHistory });
    const [price] = await live.getModelPricingBatch(claude, [timestamp]);
    const old = await readFile(priceHistory, "utf8");
    expect(inspectPricingHistory(JSON.parse(old)).get(price!.pricingVersion)).toEqual(pricing);
    const projects = path.join(root, "projects");
    const usageDir = path.join(root, "usage");
    await mkdir(projects);
    const store = new PortableUsageStore(usageDir);
    const record = message({ cache_creation: split(0, 100000) });
    await writeFile(path.join(projects, "session.jsonl"), JSON.stringify(record));
    const [legacy] = fromClaudeEntries(await entries(message({ cache_creation_input_tokens: 100000 })));
    await store.upsert(await enrichPortableEventCosts([legacy], live, "standard"));
    const before = await store.read();
    const report = await reviewUsage({ usageDir, priceHistory, claudeProjectsDirs: [projects], codexSessionsDirs: [] });
    expect(report.totals.claude).toMatchObject({ comparablePrices: 1, differentPrices: 1, hourPriceChanges: 1, matched: 1 });
    expect(report.totals.claude.priceDeltaUSD).toBeCloseTo(0.425, 10);
    expect(await store.read()).toEqual(before);
    expect(await readFile(priceHistory, "utf8")).toBe(old);
  });
});

describe("whole-request pricing", () => {
  const tokens = (inputTokens: number, model = gpt) => ({ model, inputTokens, cacheCreationTokens: 0, cacheReadTokens: 0, outputTokens: 0 });
  it.each([
    [271999, 0.6799975], [272000, 0.68], [272001, 1.360005], [300000, 1.5],
  ])("applies the 272K boundary at %i input", (input, total) => {
    expect(sumBreakdown(codexBreakdown(tokens(input), rates, "standard")!)).toBeCloseTo(total, 10);
  });

  it("counts cached and written input toward the threshold and reprices output once", () => {
    const request = { ...tokens(172001), cacheReadTokens: 100000, outputTokens: 100 };
    expect(sumBreakdown(codexBreakdown(request, rates, "standard")!)).toBeCloseTo(0.912255, 12);
    const writes = { ...request, inputTokens: 172000, cacheCreationTokens: 1 };
    expect(sumBreakdown(codexBreakdown(writes, rates, "standard")!)).toBeCloseTo(0.912255, 12);
  });

  it("honors model-specific raw rates, dates, exclusions, Fast and Flex", async () => {
    expect(codexBreakdown(tokens(300000, "gpt-5.4-mini"), rates, "standard")!.inputCostUSD).toBeCloseTo(0.75);
    expect(codexBreakdown(tokens(300000, "unrelated-gpt-5.4"), rates, "standard")!.inputCostUSD).toBeCloseTo(0.75);
    expect(codexBreakdown(tokens(300000, "openai/gpt-5.4-2026-03-05"), rates, "standard")!.inputCostUSD).toBeCloseTo(1.5);
    expect(codexBreakdown(tokens(300000), { ...rates, input_cost_per_token_above_272k_tokens: 7e-6 }, "standard")!.inputCostUSD).toBeCloseTo(2.1);
    expect(codexBreakdown(tokens(300000), rates, "flex")).toBeNull();
    expect(codexBreakdown(tokens(300000), { ...rates, provider_specific_entry: { flex: 0.5 } }, "flex")!.inputCostUSD).toBeCloseTo(0.75);
    expect(codexBreakdown(tokens(300000), rates, "fast")).toBeNull();
    const fast = tokens(300000, "gpt-5.6-sol");
    expect(codexBreakdown({ ...fast, occurredAt: "2026-08-04T23:59:59Z" }, rates, "fast")).toBeNull();
    expect(codexBreakdown({ ...fast, occurredAt: "2026-08-05T00:00:00Z" }, rates, "fast")!.inputCostUSD).toBeCloseTo(3);
    const offline = LiteLLMFetcher.forReadOnlyEstimate();
    expect((await offline.getModelPricing("gpt-5.4-pro-2026-03-05"))!.input_cost_per_token).toBe(30e-6);
    expect(codexBreakdown(tokens(1000, "gpt-5.5"), (await offline.getModelPricing("gpt-5.5"))!, "fast")!.inputCostUSD).toBeCloseTo(0.0125, 10);
  });

  it("never adds separate input contexts to decide a request rate", async () => {
    const one = { ...tokens(150000), timestamp, session: "s", directory: ".", isFallback: false,
      cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 150000 };
    const cost = await calculateCodexUsageCost([one, one], resolver(rates), "standard");
    expect(cost.apiCostUSD).toBeCloseTo(0.75, 12);
  });

  it("uses the dated Claude 4.6 transition and the separate Haiku 5.5 threshold", () => {
    const counts = { model: claude, input_tokens: 200001, output_tokens: 100 };
    expect(calculateCostBreakdown({ ...counts, timestamp: "2026-03-12T23:59:59Z" }, sonnet).inputCostUSD).toBeCloseTo(1.200006, 10);
    expect(calculateCostBreakdown({ ...counts, timestamp: "2026-03-13T00:00:00Z" }, { ...sonnet, input_cost_per_token_above_200k_tokens: 6e-6 }).inputCostUSD).toBeCloseTo(0.600003, 10);
    const haiku = { model: "claude-haiku-5-5", input_tokens: 80000, cache_read_input_tokens: 10000,
      cache_creation_input_tokens: 10000, cache_creation_1h_input_tokens: 4000, output_tokens: 100 };
    const rate = { input_cost_per_token: 1e-7, output_cost_per_token: 5e-7, cache_read_input_token_cost: 1e-8 };
    const short = calculateCostBreakdown(haiku, rate);
    const high = calculateCostBreakdown({ ...haiku, cache_read_input_tokens: 10001 }, rate);
    expect(short.outputCostUSD).toBeCloseTo(0.00005, 10);
    expect(high.outputCostUSD).toBeCloseTo(0.00025, 10);
    expect(high.cacheCreationCostUSD).toBeCloseTo(6000 * 0.625e-6 + 4000 * 1e-6, 12);
  });
});

describe("per-home Codex profiles", () => {
  it.each([
    ['service_tier = "priority"\nprofile = "standard"\n[profiles.standard]\nservice_tier = "default"', "standard", "profile"],
    ['profile = "dev.1#work"\n[profiles."dev.1#work"] # ok\nservice_tier = "priority"', "fast", "profile"],
    ["profile='work'\nprofiles.work.service_tier='flex'", "flex", "profile"],
    ['service_tier=fast\n[profiles.unused]\nservice_tier="default"', "fast", "config"],
    ['profile="x"\n[profiles.x]\nservice_tier="flex"\n[profiles.x.sub]\nservice_tier="default"', "flex", "profile"],
  ])("resolves %s", (source, speed, tierSource) => {
    expect(parseCodexProfile(source)).toEqual({ speed, tierSource });
  });

  it("ignores unrelated sections, strings, inactive profiles and comments", () => {
    expect(parseCodexProfile('instructions = """example\nservice_tier="priority"\n"""\n# service_tier="flex"\n[profiles.not_active]\nservice_tier="fast"')).toBeUndefined();
    expect(parseCodexProfile('[projects.example]\nservice_tier="fast"')).toBeUndefined();
    expect(parseCodexProfile('service_tier="unknown"')).toBeUndefined();
  });

  it("isolates roots in either order, honors recorded overrides and refreshes the config outside the file cache", async () => {
    const a = path.join(root, "a"), b = path.join(root, "b");
    const dirs = [path.join(a, "sessions"), path.join(b, "archived_sessions")];
    await Promise.all(dirs.map(dir => mkdir(dir, { recursive: true })));
    await writeFile(path.join(a, "config.toml"), 'service_tier = "priority"\nprofile = "work"\n[profiles.work]\nservice_tier="default"');
    await writeFile(path.join(b, "config.toml"), "service_tier = 'priority'");
    const [one, two] = dirs.map((baseDir, i) => ({ baseDir, file: path.join(baseDir, i + ".jsonl") }));
    await writeFile(one.file, JSON.stringify(headless));
    await writeFile(two.file, [headless, { ...headless, id: "recorded", service_tier: "default" }].map(row => JSON.stringify(row)).join("\n"));
    for (const refs of [[one, two], [two, one]]) {
      const records = fromCodexEvents(await readCodexTokensFromFilesStrict(refs));
      const priced = await enrichPortableEventCosts(records, resolver(rates), "fast");
      expect(priced.map(row => row.pricingVersion).sort()).toEqual(["fixture;speed=standard", "fixture;via=config;speed=fast", "fixture;via=profile;speed=standard"]);
      expect(priced.reduce((sum, row) => sum + row.costUSD!, 0)).toBeCloseTo(0.0106, 12);
    }
    const usageDir = path.join(root, "usage");
    const store = new PortableUsageStore(usageDir);
    await ingestPortableUsage({ store, claudeRefs: [], codexSessionsDirs: dirs, enrichCosts: rows => enrichPortableEventCosts(rows, resolver(rates), "standard") });
    expect(await store.read()).toHaveLength(3);
    expect((await readCodexTokensForPeriod(dirs, new Date(0))).filter(e => e.speed === "fast")).toHaveLength(1);
    await writeFile(path.join(a, "config.toml"), "service_tier = 'priority'");
    expect((await readCodexTokensForPeriod(dirs, new Date(0))).filter(e => e.speed === "fast")).toHaveLength(2);
  });
});

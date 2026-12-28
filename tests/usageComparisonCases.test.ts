import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { it, expect } from "vitest";
import { generateUsageReport } from "../src/reports/reportService";
import { PortableUsageStore } from "../src/portable/usageStore";
import { enrichPortableEventCosts } from "../src/portable/costEnrichment";
import { ingestPortableUsage } from "../src/portable/ingestion";
import { LiteLLMFetcher } from "../src/pricing/litellm-fetcher";
import { HistoricalPricingResolver } from "../src/pricing/historical-pricing-resolver";

const day = (n: number) => "2026-12-" + String(n).padStart(2, "0");
const at = (n: number, hour = 10) => day(n) + "T" + hour + ":00:00.000Z";
const model = "gpt-5.4";
const meta = (id: string, forked_from_id?: string) => ({ type: "session_meta", payload: { id, forked_from_id } });
const marker = (id: string) => ({ type: "event_msg", payload: { type: "thread_settings_applied", thread_id: id } });
function count(n: number, input = 1000, output = 10, hour = 10, prior = 0, cached = 0) {
  const values = (input_tokens: number, output_tokens: number) => ({ input_tokens, output_tokens, cached_input_tokens: cached });
  return { type: "event_msg", timestamp: at(n, hour), payload: { type: "token_count", info: {
    model, last_token_usage: values(input, output), total_token_usage: values(input + prior, output + (prior === 1000 ? 10 : 0)),
  } } };
}

// Expected values are computed per request. In particular day 22 contains
// two independent calls at the same instant, and day 23 has no long request.
const expected = [
  [1, 100000, 0.375], [2, 100000, 0.6], [3, 100000, 0.51], [4, 100000, 0.43],
  [5, 5000, 0], [6, 30000, 0.1125], [7, 10000, 0.0375], [9, 134, 0.00057],
  [10, 1010, 0.00265], [11, 1010, 0.00265], [12, 1430, 0.00395], [13, 1430, 0.00395],
  [14, 1010, 0.00265], [15, 1010, 0.00265], [16, 300000, 1.5], [17, 272000, 0.68],
  [18, 272001, 1.360005], [19, 120, 0.00055], [20, 1430, 0.00395], [21, 2020, 0.0053],
  [22, 2020, 0.0053], [23, 300000, 0.75], [24, 120, 0.00055], [25, 1010, 0.00265],
  [26, 1010, 0.00265], [27, 272101, 0.912255],
];

it("imports and reopens the 26-day accounting matrix with exact UTC totals, a single price gap and the Vienna date boundary", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "quota-matrix-"));
  try {
    const [projects, active, archive] = ["projects", "sessions", "archived_sessions"].map(name => path.join(root, name));
    for (const dir of [projects, active, archive]) await mkdir(dir);
    async function save(dir: string, name: string, entries: unknown[], compressed = false) {
      const bytes = Buffer.from(entries.map(event => JSON.stringify(event)).join("\n") + "\n");
      await writeFile(path.join(dir, name + (compressed ? ".jsonl.zst" : ".jsonl")), compressed ? zstdCompressSync(bytes) : bytes);
    }
    const sonnet = "claude-sonnet-4-6";
    for (const [n, short, long] of [[1,100000,0], [2,0,100000], [3,40000,60000], [4,0,100000],
      [5,5000,0], [6,10000,0], [6,20000,0], [7,10000,0]]) {
      const id = n + "-" + short;
      await save(projects, id, [{
        type: "assistant", timestamp: at(n, n === 7 ? 23 : 12), cwd: n === 6 && short === 20000 ? "C:/B/api" : "C:/A/api",
        sessionId: id, requestId: "r-" + id, ...(n === 4 ? { costUSD: 0.43 } : {}),
        message: { id: "m-" + id, model: n === 5 ? "unknown-fixture-model" : sonnet, usage: {
          cache_creation_input_tokens: short + long,
          cache_creation: { ephemeral_5m_input_tokens: short, ephemeral_1h_input_tokens: long },
        } },
      }]);
    }
    const parent = { type: "assistant", timestamp: at(9), sessionId: "parent",
      message: { id: "original", model: sonnet, usage: { input_tokens: 100, output_tokens: 10 } } };
    await save(projects, "parent", [parent]);
    await save(projects, "child", [
      { ...parent, sessionId: "child", forkedFrom: { sessionId: "parent", messageUuid: "original" } },
      { ...parent, sessionId: "child", timestamp: at(9,11), message: { id: "new", model: sonnet, usage: { input_tokens: 20, output_tokens: 4 } } },
    ]);
    await writeFile(path.join(root, "config.toml"), 'service_tier="priority"\nprofile="work"\n[profiles.work]\nservice_tier="default"');
    for (const n of [10, 11, 15, 25, 26]) await save(n >= 25 ? archive : active, String(n), [count(n)], n === 11 || n === 25);
    await save(active, "15", [count(15)], true);
    for (const n of [12, 13, 20]) {
      const owner = "parent-" + n, child = "child-" + n;
      await save(active, owner, [meta(owner), count(n)]);
      await save(active, child, [meta(child, owner), ...(n === 13 ? [marker(owner)] : []),
        count(n, 1000, 10, n === 20 ? 11 : 10), ...(n === 13 ? [marker(child)] : []), count(n, 400, 20, 12, 1000)]);
    }
    await save(active, "14", [count(14), count(14,1000,10,11)]);
    for (const [n, input] of [[16,300000], [17,272000], [18,272001]]) await save(active, String(n), [count(n,input,0)]);
    for (const n of [19, 24]) await save(active, String(n), [{ ...(n === 19 ? { type: "result" } : {}),
      model, timestamp: at(n), usage: { input_tokens: 100, output_tokens: 20 } }]);
    for (const n of [21, 22]) {
      await save(active, n + "a", [count(n)]);
      await save(active, n + "b", [count(n,1000,10,n === 21 ? 11 : 10)]);
    }
    await save(active, "23", [count(23,150000,0), count(23,150000,0,11,150000)]);
    await save(active, "27", [count(27,272001,100,10,0,100000)]);
    const prices = new HistoricalPricingResolver(LiteLLMFetcher.forReadOnlyEstimate(), { historyPath: path.join(root, "rates.json") });
    const usageDir = path.join(root, "usage");
    const ingest = () => ingestPortableUsage({ store: new PortableUsageStore(usageDir), protectExistingHistory: true,
      claudeProjectsDirs: [projects], codexSessionsDirs: [active, archive],
      enrichCosts: rows => enrichPortableEventCosts(rows, prices, "standard") });
    expect(await ingest()).toMatchObject({ scanned: 33, errors: [] });
    const usageStore = new PortableUsageStore(usageDir);
    const before = await usageStore.read();
    expect(await ingest()).toMatchObject({ changed: 0, inserted: 0, updated: 0, errors: [] });
    expect(await new PortableUsageStore(usageDir).read()).toEqual(before);
    const request = { provider: "all", type: "daily", source: "portable", timezone: "UTC", order: "asc" } as const;
    const { rows } = await generateUsageReport(request, { usageStore });
    expect(rows).toHaveLength(expected.length);
    for (const [i, [n, tokens, usd]] of expected.entries()) {
      expect(rows[i], day(n)).toMatchObject({ bucket: day(n), totalTokens: tokens });
      expect(rows[i].costUSD, day(n)).toBeCloseTo(usd, 10);
      expect(!!rows[i].partialPricing, day(n)).toBe(n === 5);
    }
    const vienna = await generateUsageReport({ ...request, timezone: "Europe/Vienna", since: day(8), until: day(8) }, { usageStore });
    expect(vienna.totals.totalTokens).toBe(10000);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30000);

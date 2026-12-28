import { appendFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { reviewUsage } from "../src/portable/usageReview";
import { fromClaudeEntries, fromCodexEvents } from "../src/portable/eventAdapters";
import { UsageComparison } from "../src/portable/usageComparison";

function entry(session: string, hour = 1, output = 7) {
  return fromCodexEvents([{
    session, timestamp: new Date(Date.UTC(2026, 8, 3, hour)).toISOString(),
    model: "gpt-5.4", directory: ".", isFallback: false,
    inputTokens: 100, cachedInputTokens: 30, outputTokens: output, reasoningOutputTokens: 1,
    totalTokens: 100 + output,
  }])[0];
}

describe("read-only overlap evidence", () => {
  it("verifies repeated Codex counters against both physical rows and reports unpaired records", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "quota-review-repeat-"));
    try {
      const usageDir = path.join(root, "usage"), sessions = path.join(root, "sessions");
      await mkdir(path.join(usageDir, "events"), { recursive: true });
      await mkdir(sessions);
      const first = entry("thread", 1), later = entry("thread", 2);
      const usage = { input_tokens: 100, cached_input_tokens: 30, output_tokens: 7, reasoning_output_tokens: 1 };
      const rows = [first, later].map(event => ({ type: "event_msg", timestamp: event.occurredAt,
        payload: { type: "token_count", info: { last_token_usage: usage, total_token_usage: usage, model: event.model } },
      }));
      const orphan = { type: "token_usage_record", timestamp: later.occurredAt, payload: { response_id: "unpaired", usage } };
      await writeFile(path.join(sessions, "thread.jsonl"), [...rows, orphan].map(row => JSON.stringify(row) + "\n").join(""));
      const partition = path.join(usageDir, "events", "2026-09.jsonl");
      const run = () => reviewUsage({ usageDir, codexSessionsDirs: [sessions], claudeProjectsDirs: [] });
      const original = [first, later].map(row => JSON.stringify(row) + "\n").join("");
      await writeFile(partition, original);
      expect(await run()).toMatchObject({
        coverage: { codex: { unpairedRecord: 1, repeatedCounters: 1 } },
        totals: { codex: { stored: 2, reconstructed: 1, matched: 1, repeatedSnapshots: 1, duplicateTokens: 107 } },
      });
      expect(await readFile(partition, "utf8")).toBe(original);
      await writeFile(partition, JSON.stringify(later) + "\n");
      expect((await run()).totals.codex).toMatchObject({ possibleDuplicates: 0, missing: 1, unavailable: 1 });
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("requires a retained Claude original to label an inherited entry in storage", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "quota-review-fork-"));
    try {
      const usageDir = path.join(root, "usage"), projects = path.join(root, "projects");
      await mkdir(path.join(usageDir, "events"), { recursive: true });
      await mkdir(projects);
      const timestamp = "2026-09-10T00:00:00.000Z", model = "claude-sonnet-4-6";
      const partition = path.join(usageDir, "events", "2026-09.jsonl");
      const [parent, child] = fromClaudeEntries(["parent", "child"].map(session => ({
        provider: "claude", session, timestamp, model, sourceEventId: "msg", project: "fixture",
        inputTokens: 100, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0,
      })));
      const message = { type: "assistant", timestamp, message: { id: "msg", model, usage: { input_tokens: 100, output_tokens: 2 } } };
      await writeFile(path.join(projects, "a.jsonl"), JSON.stringify({
        ...message, sessionId: "child", forkedFrom: { sessionId: "parent" },
      }) + "\n");
      await writeFile(path.join(projects, "z.jsonl"), JSON.stringify({ ...message, sessionId: "parent" }) + "\n");
      await writeFile(partition, JSON.stringify(parent) + "\n" + JSON.stringify(child) + "\n");
      const run = () => reviewUsage({ usageDir, codexSessionsDirs: [], claudeProjectsDirs: [projects] });
      expect((await run()).totals.claude).toMatchObject({ matched: 1, possibleDuplicates: 1, linkedCopies: 1 });
      await writeFile(partition, JSON.stringify(child) + "\n");
      expect((await run()).totals.claude).toMatchObject({ possibleDuplicates: 0, missing: 1, unavailable: 1, sameUsageOtherId: 1 });
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("flags concurrent changes without incorporating them into the read snapshot", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "quota-review-stale-"));
    try {
      const usageDir = path.join(root, "usage");
      await mkdir(path.join(usageDir, "events"), { recursive: true });
      const partition = path.join(usageDir, "events", "2026-09.jsonl");
      await writeFile(partition, "bad\n" + JSON.stringify(entry("first")) + "\n");
      const report = await reviewUsage({ usageDir, codexSessionsDirs: [path.join(root, "missing")], claudeProjectsDirs: [] },
        () => appendFileSync(partition, JSON.stringify(entry("second")) + "\n"));
      expect(report).toMatchObject({ changedSinceStart: true, invalidRows: 1,
        coverage: { codex: { unreadableRoots: 1 } }, totals: { codex: { stored: 1 } } });
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("distinguishes a current profile, an explicit tier, missing evidence and lower recorded prices", async () => {
    const join = new UsageComparison(new Map([["rate", { input_cost_per_token: 0.001, output_cost_per_token: 0.001 }]]));
    const a = entry("profile"), b = entry("explicit"), c = entry("unknown"), d = entry("no-rate"), e = entry("recorded");
    const f = { ...entry("long"), inputTokens: 300000 };
    for (const event of [a, b, e, f]) join.store({ ...event, costUSD: 0.107, pricingVersion: "rate;speed=standard" });
    join.store({ ...c, costUSD: 1, pricingVersion: "rate" });
    join.store({ ...d, costUSD: 1, pricingVersion: "other;speed=standard" });
    await join.compare({ ...a, pricingVersion: "pending;via=profile;speed=fast" });
    await join.compare({ ...b, pricingVersion: "pending;speed=fast" });
    await join.compare(c);
    await join.compare(d);
    await join.compare({ ...e, costUSD: 0 });
    await join.compare(f);
    const result = join.finish().totals.codex;
    expect(result).toMatchObject({ currentTierDiffers: 1, explicitTierDiffers: 1, comparablePrices: 4, tierUnknown: 1,
      noHistoricalRate: 1, lowerPrices: 1, higherPrices: 2, longPriceChanges: 1, differentPrices: 3 });
    expect(result.priceDeltaUSD).toBeCloseTo((300000 + 30) * 0.002 + 7 * 0.0015 - 0.107, 9);
  });

  it("uses UTC for old offsets that cross a month boundary and compares exact instants", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "quota-review-offset-"));
    try {
      const event = { ...entry("moved"), occurredAt: "2026-03-01T00:15:00+01:00" };
      const canonical = { ...event, occurredAt: "2026-02-28T23:15:00.000Z" };
      const join = new UsageComparison(new Map());
      join.store(event);
      await join.compare(canonical);
      await join.compare({ ...entry("near"), occurredAt: event.occurredAt });
      expect(join.finish().months).toMatchObject([{ period: "2026-02", matched: 1, withinHistory: 1 }]);
      const usageDir = path.join(root, "usage");
      await mkdir(path.join(usageDir, "events"), { recursive: true });
      await writeFile(path.join(usageDir, "events", "2026-02.jsonl"), JSON.stringify(event) + "\n");
      const review = await reviewUsage({ usageDir, codexSessionsDirs: [], claudeProjectsDirs: [] });
      expect(review.invalidRows).toBe(0);
      expect(review.months).toMatchObject([{ period: "2026-02", stored: 1 }]);
      expect(review.spans.codex).toEqual({ firstDay: "2026-02-28", lastDay: "2026-02-28" });
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("finds a unique alternate identity only among otherwise unmatched records", async () => {
    const join = new UsageComparison(new Map());
    const preserved = entry("still-visible", 3);
    join.store(entry("gone"));
    join.store(entry("still-visible", 2));
    join.store(preserved);
    await join.compare(entry("moved"));
    await join.compare(entry("changed", 2, 8));
    await join.compare(preserved);
    await join.compare(entry("parallel", 3));
    const result = join.finish();
    expect(result.totals.codex).toMatchObject({
      stored: 3, reconstructed: 4, missing: 3, unavailable: 2, unavailableWithoutSession: 1,
      unavailableInSeenSession: 1, sameUsageOtherId: 1, ambiguousOtherId: 0, matched: 1, possibleDuplicates: 0,
    });
    expect(result.months).toEqual([{ period: "2026-09", provider: "codex", ...result.totals.codex }]);
    expect(JSON.stringify(result)).not.toContain(preserved.sessionKey);
  });

  it.each([[1, 2], [2, 1], [2, 2]])("leaves %i stored and %i log-only lookalikes unresolved", async (stored, logs) => {
    const join = new UsageComparison(new Map());
    for (let i = 0; i < stored; i++) join.store(entry("original-" + i));
    for (let i = 0; i < logs; i++) await join.compare(entry("new-" + i));
    expect(join.finish().totals.codex).toMatchObject({
      missing: logs, unavailable: stored, ambiguousOtherId: stored, sameUsageOtherId: 0, possibleDuplicates: 0,
    });
  });

  it("excludes proven replay candidates, collisions and synthetic usage from the alternate ID check", async () => {
    const join = new UsageComparison(new Map());
    const owner = entry("parent"), copy = entry("copy"), repeated = entry("repeated");
    join.store(owner);
    join.store(copy);
    join.store(repeated);
    join.store(repeated);
    join.store({ ...entry("legacy"), synthetic: true });
    join.possibleCopy(copy, owner);
    await join.compare(entry("independent"));
    await join.compare(owner);
    await join.compare(owner);
    expect(join.finish()).toMatchObject({
      sourceOverlaps: 1, repeatedIds: 1, totals: { codex: {
        stored: 3, matched: 1, unavailable: 0, possibleDuplicates: 1, linkedCopies: 1, ambiguous: 1,
        missing: 1, legacy: 1, sameUsageOtherId: 0, ambiguousOtherId: 0,
      } },
    });
  });

  it("keeps cases without a stored period separate and ignores implausible copy evidence", async () => {
    const join = new UsageComparison(new Map());
    await join.compare(entry("new-session"));
    expect(join.finish().totals.codex).toMatchObject({ missing: 1, noHistory: 1, withinHistory: 0 });
    const check = new UsageComparison(new Map());
    const first = entry("first"), other = entry("other", 1, 9);
    check.store(first);
    check.store(other);
    check.possibleCopy(other, first);
    await check.compare(first);
    expect(check.finish().totals.codex).toMatchObject({ unavailable: 1, possibleDuplicates: 0 });
  });
});

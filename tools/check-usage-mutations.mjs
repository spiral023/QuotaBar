// Run from the repository root. Vite applies each change to one in-memory module.
import { startVitest } from "vitest/node";

const claude = "pricing/jsonl-reader";
const codex = "pricing/codex-log-reader";
const usageSuites = ["claude-selection", "codex-compaction", "codex-fork", "codex-log-reader", "cost-calculator",
  "requestPricing", "usageCoverage"];
const usageMutations = [
  ["retain copied advisors", claude, "!hasUsage(tokens)", "false"],
  ["ignore zero cache totals", claude, "usage.cache_creation_input_tokens !== undefined", "usage.cache_creation_input_tokens"],
  ["omit one-hour writes", claude, "positiveNumber(short) + positiveNumber(long)", "positiveNumber(short)"],
  ["discard advisor-only turns", claude, 'iteration?.type === "message" && usage.input_tokens', 'iteration && usage.input_tokens'],
  ["repeat unchanged counts", codex, "if (sameTotals(totals, oldTotals))", "if (false)"],
  ["double count reasoning", codex, "totalTokens: delta.total_tokens,", "totalTokens: delta.total_tokens + delta.reasoning_output_tokens,"],
  ["forget thread coverage", codex, "record.thread && total && sameTotals(record.thread, total)", "false"],
  ["ignore earlier marker", codex, "this.markers.delete(id)", "false"],
  ["allow overlapping writes", codex, "delta.input_tokens - read", "delta.input_tokens"],
  ["lose cache aliases", codex, "obj.cache_write_input_tokens ?? obj.cache_creation_input_tokens", "obj.cache_write_input_tokens"],
  ["bill at threshold", "pricing/cost-calculator", "totalInputContext > TIERED_THRESHOLD", "totalInputContext >= TIERED_THRESHOLD"],
  ["reuse compaction identity", "portable/eventIdentity", '["codex-compaction", responseId]', '["codex-compaction"]'],
  ["count hour writes twice", "pricing/cost-calculator", "cost(writes - oneHour, shortRate)", "cost(writes, shortRate)"],
  ["bill at 272K", "pricing/codex-pricing", "context > 272_000", "context >= 272_000"],
  ["ignore cached context", "pricing/codex-pricing", "tokens.inputTokens + tokens.cacheReadTokens + tokens.cacheCreationTokens", "tokens.inputTokens"],
  ["ignore active profile", "pricing/codex-profile", "if (override) return", "if (false) return"],
  ["accept inherited prefix", "pricing/codex-replay", "return ordered.slice(count);", "return ordered;"],
  ["lose first owner", "portable/codexClaims", "original && committed.has(copy.id)", "false"],
  ["drop headless results", "pricing/codex-log-reader", "if (envelope) {", "if (false) {"],
  ["drop archives", "pricing/transcript-files", 'entry.name.endsWith(".jsonl.zst")', "false"],
  ["forget old history boundary", "portable/ingestion", "Date.parse(timestamp) > protectedThrough[provider]", "true"],
];

const groups = [
  [usageSuites, usageMutations],
  [["weeklyForecast", "bonusReset", "burnRateTracker", "remainingSeries"], [
    ["shift weekday", "main/weeklyForecast", "new Date(t).getUTCDay()] / 24", "(new Date(t).getUTCDay() + 1) % 7] / 24"],
    ["ignore midnight", "main/weeklyForecast", "startOfUtcDay(t) + DAY_MS", "Infinity"],
    ["deplete exactly at reset", "main/weeklyForecast", "limitAt < resetMs!", "limitAt <= resetMs!"],
    ["miss exact bonus", "usage/weeklyTransition", "drop >= BONUS_DROP_MIN_PCT", "drop > BONUS_DROP_MIN_PCT"],
    ["delay rate", "usage/burnRateTracker", "dtMs < MIN_SPAN_MS", "dtMs <= MIN_SPAN_MS"],
    ["discard 15-point correction", "usage/burnRateTracker", "point.pct < previous.pct - RESET_DROP_THRESHOLD", "point.pct <= previous.pct - RESET_DROP_THRESHOLD"],
    ["ignore age", "main/remainingSeries", "now - measured > GAP_THRESHOLD_MS", "false"],
  ]],
  [["notifications", "scopedWarnings"], [
    ["miss exact reset", "main/notificationEngine", "prevResetMs <= now.getTime()", "prevResetMs < now.getTime()"],
    ["miss saturated reset", "main/notificationEngine", "!confirmedDrop", "pPrev < 99.5"],
    ["ignore global spacing", "main/notificationEngine", "quietNow || gapActive", "quietNow"],
    ["mute critical alerts", "main/notificationEngine", 'muted && event.severity !== "critical"', "muted"],
  ]],
  [["analyticsDeepDive", "portableAnalyticsParity", "portableReports"], [
    ["use UTC weeks", "main/analyticsSummary", "zonedDayKey(new Date(e.timestamp), timeZone)).codexEvents", 'zonedDayKey(new Date(e.timestamp), "UTC")).codexEvents'],
    ["compare timestamp strings", "reports/reportService", "compareOccurredAt(occurredAt, group.last) > 0", "occurredAt > group.last"],
  ]],
  [["refreshLoop"], [
    ["keep old account rate", "usage/refreshLoop", "this.burnRateTracker.clearProvider(snapshot.provider);", ""],
    ["carry bonus between accounts", "usage/refreshLoop", "this.bonusTracker?.clearProvider(snapshot.provider);", ""],
    ["learn across logins", "usage/refreshLoop", "this.windowRatioTracker?.clearObservations(snapshot.provider);", ""],
  ]],
];

async function run(suites, mutation) {
  let injected = false;
  const plugin = {
    name: "quotabar-usage-mutation",
    enforce: "pre",
    transform(source, id) {
      if (!mutation || !id.endsWith("/src/" + mutation[1] + ".ts")) return;
      const [, , original, replacement] = mutation;
      if (source.split(original).length !== 2) throw new Error("Mutation anchor changed");
      injected = true;
      return { code: source.replace(original, replacement), map: null };
    },
  };
  const ctx = await startVitest("test", suites.map(s => "tests/" + s + ".test.ts"),
    { watch: false, reporters: [{}], cache: false, fsModuleCache: false }, { plugins: [plugin] });
  try {
    const modules = ctx.state.getTestModules();
    const tests = modules.flatMap(m => [...m.children.allTests()]);
    const failed = tests.filter(t => t.result().state === "failed");
    if (modules.length !== suites.length || !tests.length || (mutation && !injected)
      || ctx.state.getUnhandledErrors().length || modules.some(m => m.errors().length)
      || failed.some(t => !t.result().errors.some(e => e.name === "AssertionError"))) {
      console.error({ mutation: mutation?.[0], injected, modules: modules.length, tests: tests.length,
        errors: modules.flatMap(m => m.errors().map(e => e.name)), failures: failed.map(t => t.result().errors.map(e => e.name)) });
      throw new Error("Incomplete mutation run. Check the source anchors and run the suites directly.");
    }
    return { count: tests.length, failed };
  } finally {
    await ctx.close();
  }
}

let detected = 0;
let total = 0;
for (const [suites, mutations] of groups) {
  const baseline = await run(suites);
  if (baseline.failed.length || process.exitCode) throw new Error("Baseline failed");
  console.log("Baseline passed", baseline.count, suites.join(", "));
  for (const mutation of mutations) {
    const { count, failed } = await run(suites, mutation);
    if (count !== baseline.count) throw new Error("Test count changed");
    total++;
    if (failed.length) detected++;
    console.log(failed.length ? "DETECTED" : "SURVIVED", mutation[0], failed[0]?.name ?? "");
    process.exitCode = 0;
  }
}
console.log("Detected", detected, "of", total);
if (detected !== total) process.exitCode = 1;

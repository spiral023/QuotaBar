import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { validIpcArguments } from "../src/shared/ipcContract";
import { exportQuery, serializeReport, type ExportRequest } from "../src/reports/exportReport";
import { hasReadOnlyCommand, runReadOnlyCommand } from "../src/reports/command";
import { generateUsageReport } from "../src/reports/reportService";
import { readStatus } from "../src/usage/localStatus";
import type { PortableUsageEvent } from "../src/portable/types";

let usageDir: string, snapshotPath: string;
const day = "2026-03-29";
const args = ["--report", "--since", day, "--until", day, "--timezone", "Europe/Vienna", "--provider", "all"];
const base = { schemaVersion: 1, provider: "claude", source: "claude-log", synthetic: false, projectName: "api",
  sessionKey: "private-session", occurredAt: "2026-03-28T23:15:00.000Z", model: "sonnet",
  inputTokens: 10, outputTokens: 5, cacheCreationTokens: 0, cacheReadTokens: 0, reasoningOutputTokens: 0,
  costUSD: 0.1 } as const;
const usageEvents: PortableUsageEvent[] = [
  { ...base, id: "one", projectId: "a".repeat(64) },
  { ...base, id: "two", projectId: "b".repeat(64), inputTokens: 30, occurredAt: "2026-03-29T01:15:00.000Z", costUSD: 0.03 },
  { ...base, id: "three", projectName: "private", sessionKey: "another-name", provider: "codex", source: "codex-log", costUSD: undefined },
  { ...base, id: "four", occurredAt: "2026-03-29T22:00:00.000Z", costUSD: 800 },
];
const run = (...argv: string[]) => runReadOnlyCommand(argv, { usageDir, snapshotPath });
beforeEach(async () => {
  usageDir = await fs.mkdtemp(path.join(os.tmpdir(), "quotabar-cli-"));
  await fs.mkdir(path.join(usageDir, "events"));
  snapshotPath = path.join(usageDir, "snapshot.json");
  await fs.writeFile(path.join(usageDir, "events", "2026-03.jsonl"), usageEvents.map(item => JSON.stringify(item)).join("\n"));
});
afterEach(async () => { await fs.rm(usageDir, { recursive: true, force: true }); });

describe("one-shot usage command", () => {
  it.each(["daily", "weekly", "monthly", "hourly", "sessions", "projects"] as const)("reproduces anonymous %s GUI totals across DST", async group => {
    const query: ExportRequest = { view: group === "sessions" || group === "projects" ? group : "periods",
      type: group === "sessions" || group === "projects" ? "daily" : group,
      format: "json", timezone: "Europe/Vienna", since: day, until: day, provider: "all" };
    const report = await generateUsageReport({ ...exportQuery(query), source: "portable" }, { usageEvents });
    const output = await run(...args, "--group", group);
    const data = JSON.parse(output);
    expect(data.totals).toEqual({ ...report.totals, partialPricing: true });
    expect(data.totals.totalTokens).toBe(65);
    expect(data.totals.costUSD).toBeCloseTo(0.13);
    expect(output).not.toMatch(/private|another-name|api|[a-f0-9]{64}/);
    if (group === "projects" || group === "sessions") expect(new Set(data.rows.map((row: { project: string }) => row.project)).size).toBe(3);
    expect(await fs.readdir(usageDir)).toEqual(["events"]);
  });
  it("uses explicit allowlists for both formats including nested values and does not sort by hidden cost", async () => {
    for (const format of ["json", "csv"]) {
      const output = await run(...args, "--group", "projects", "--format", format, "--no-cost");
      expect(output).not.toMatch(/cost|USD|price|pricing|0\.03|0\.1\b/i);
      if (format === "json") expect(JSON.parse(output).rows[0].totalTokens).toBe(35);
      else expect(output).toContain('"Project 1"');
    }
    const query = { format: "json", view: "periods", type: "daily", timezone: "UTC", provider: "all", noCost: true } as const;
    expect(validIpcArguments("reports:export", [query])).toBe(true);
    expect(validIpcArguments("reports:export", [{ ...query, noCost: "false" }])).toBe(false);
    const report = await generateUsageReport({ ...exportQuery(query), source: "portable", breakdown: true }, { usageEvents });
    Object.assign(report.totals, { nested: { inputCostUSD: 100 } });
    expect(serializeReport(report, query)).not.toMatch(/USD|cost|pricing|nested/i);
  });
  it("honors provider and range, returns empty headers and never recovers a pending journal", async () => {
    const data = JSON.parse(await run("--report", "--provider", "codex"));
    expect(data.totals.totalTokens).toBe(15);
    expect(JSON.parse(await run("--report", "--until", "2020-01-01")).rows).toEqual([]);
    expect((await run("--report", "--format", "csv", "--until", "2020-01-01")).trim().split("\n")).toHaveLength(1);
    const journal = path.join(usageDir, "pending-store-transaction.json");
    await fs.writeFile(journal, "private-value");
    await expect(run("--report")).rejects.toThrow("Usage history is unavailable");
    expect(await fs.readFile(journal, "utf8")).toBe("private-value");
  });
  it.each([["--since", "2026-02-29"], ["--until", "2025-01-01", "--since", "2026-01-01"],
    ["--group", "bad"], ["--provider", "other"], ["--format", "xml"], ["--timezone", "Unknown/Place"],
    ["--since"], ["--no-cost", "--no-cost"], ["--format", "csv", "--format", "json"], ["--path", "private"]])(
    "rejects invalid flags without echoing values (%s)", async (...argv) => {
      await expect(run("--report", ...argv)).rejects.toThrow("Invalid report options");
    });
  it("does not mix commands or pass arbitrary flags through to startup", async () => {
    for (const flag of ["--status", "--REPORT", "--report=value", "--status=bad"]) {
      expect(hasReadOnlyCommand(["--another", flag])).toBe(true);
    }
    expect(hasReadOnlyCommand(["--open-window", "file--report", "--status-line"])).toBe(false);
    await expect(run("--report=bad")).rejects.toThrow("Invalid report options");
    await expect(run("--report", "--group", "periods")).rejects.toThrow("Invalid report options");
    await expect(run("--status", "--report")).rejects.toThrow();
    await expect(run("--status", "--open-window")).rejects.toThrow();
    expect(await run("--report", "--help")).toContain("--no-cost");
  });
});

describe("cache-only status", () => {
  const now = new Date("2026-03-29T10:00:00Z");
  const measuredAt = "2026-03-29T09:55:00.000Z";
  const windows = [{ name: "fiveHour", usedPercent: 0, resetsAt: "2026-03-29T11:00:00Z", label: "private" },
    { name: "weekly", usedPercent: 100 }, { name: "bad", usedPercent: 3 }, { name: "monthly", usedPercent: true }];
  const item = { provider: "claude", status: "ok", updatedAt: measuredAt, identity: { email: "private@example.invalid" },
    errorMessage: "private error", planType: "private", windows };
  it("exposes only measured windows and anonymous ordinal labels with a version and age", async () => {
    await fs.writeFile(snapshotPath, JSON.stringify([item, { ...item, provider: "codex", status: "stale", measuredAt,
      updatedAt: "2026-03-29T09:59:59Z" }, { ...item, provider: "other" }, { ...item, status: "error" }]));
    const status = await readStatus(snapshotPath, "all", now);
    expect(status).toMatchObject({ schemaVersion: 1, generatedAt: now.toISOString(), providers: [
      { provider: "claude", account: "Claude 1", status: "ok", ageSeconds: 300, measuredAt, windows: [
        { name: "fiveHour", usedPercent: 0, remainingPercent: 100, resetsAt: "2026-03-29T11:00:00.000Z" },
        { name: "weekly", usedPercent: 100, remainingPercent: 0, resetsAt: null },
      ] },
      { provider: "codex", account: "Codex 1", status: "stale", ageSeconds: 300, measuredAt },
      { account: "Claude 2", status: "unavailable", measuredAt: null, ageSeconds: null, windows: [] },
    ] });
    const output = await run("--status", "--provider", "codex");
    expect(JSON.parse(output).providers).toHaveLength(1);
    expect(JSON.stringify(status) + output).not.toMatch(/private|email|example|errorMessage|label|identity|planType/);
  });
  it("keeps all public fields in sync with the published v1 status schema", async () => {
    const schema = JSON.parse(await fs.readFile(path.join(process.cwd(), "docs", "quotabar-status.schema.json"), "utf8"));
    const { reading, window } = schema.definitions;
    await fs.writeFile(snapshotPath, JSON.stringify([item, { ...item, status: "unavailable" }]));
    const oneLine = await run("--status");
    expect(oneLine.trim().split(/\r?\n/)).toHaveLength(1);
    const status = JSON.parse(oneLine);
    expect(status.schemaVersion).toBe(schema.properties.schemaVersion.const);
    expect(status.generatedAt).toMatch(new RegExp(schema.definitions.instant.pattern));
    const fields = (data: object, spec: { additionalProperties: boolean; required: string[] }) => {
      expect(spec.additionalProperties).toBe(false);
      expect(Object.keys(data).sort()).toEqual([...spec.required].sort());
    };
    fields(status, schema);
    expect(status.providers).toHaveLength(2);
    for (const data of status.providers) {
      fields(data, reading);
      expect(data.account).toMatch(new RegExp(reading.properties.account.pattern));
      expect(reading.properties.status.enum).toContain(data.status);
      for (const quota of data.windows) {
        fields(quota, window);
        expect(window.properties.name.enum).toContain(quota.name);
        expect(quota.usedPercent + quota.remainingPercent).toBe(100);
      }
    }
  });

  it("applies freshness cutoffs to the original measurement and preserves real zeros", async () => {
    const offsets = [-600_001, -600_000, 0, 60_000, 60_001];
    await fs.writeFile(snapshotPath, JSON.stringify(offsets.map(offset => ({
      ...item, updatedAt: new Date(now.getTime() + offset).toISOString(),
      windows: [{ name: "weekly", usedPercent: 101 }, { name: "weekly", usedPercent: 100 },
        { name: "weekly", usedPercent: 50 }, { name: "session", usedPercent: -1 }],
    }))));
    const { providers } = await readStatus(snapshotPath, "all", now);
    expect(providers.map(p => [p.status, p.ageSeconds])).toEqual([
      ["stale", 600], ["ok", 600], ["ok", 0], ["ok", 0], ["stale", null],
    ]);
    for (const row of providers) expect(row.windows).toEqual([
      { name: "weekly", usedPercent: 100, remainingPercent: 0, resetsAt: null },
    ]);
  });

  it("handles absent, invalid, old and future data without pretending the cache is fresh", async () => {
    expect(JSON.parse(await run("--status")).providers).toEqual([]);
    await fs.writeFile(snapshotPath, "{");
    expect((await readStatus(snapshotPath, "all", now)).providers).toEqual([]);
    await fs.writeFile(snapshotPath, JSON.stringify(["invalid", "2026-03-29T09:49:59Z", "2026-03-29T10:04:00Z"]
      .map(updatedAt => ({ ...item, updatedAt }))));
    const { providers } = await readStatus(snapshotPath, "all", now);
    expect(providers.map(p => p.status)).toEqual(["stale", "stale", "stale"]);
    expect(providers.map(p => p.ageSeconds)).toEqual([null, 601, null]);
  });
});

import { describe, expect, it } from "vitest";
import { runAnalyticsTask } from "../src/main/analyticsWorker";
import { generateUsageReport } from "../src/reports/reportService";
import { exportQuery, serializeReport, type ExportRequest } from "../src/reports/exportReport";
import { rendererReportMapper } from "../src/reports/rendererReport";
import type { PortableUsageEvent } from "../src/portable/types";
import { validIpcArguments } from "../src/shared/ipcContract";

const query: ExportRequest = { type: "daily", view: "projects", provider: "all", format: "json", timezone: "UTC" };
const fixture: PortableUsageEvent = {
  schemaVersion: 1, id: "1".repeat(64), provider: "claude", source: "claude-log",
  occurredAt: "2026-01-02T12:00:00Z", projectName: "private-name", sessionKey: "private-session",
  synthetic: false, inputTokens: 10, outputTokens: 2, reasoningOutputTokens: 0,
  cacheCreationTokens: 3, cacheReadTokens: 40, model: "fixture", costUSD: 0.25,
};
const usageEvents: PortableUsageEvent[] = [
  fixture, { ...fixture, sessionKey: "second", costUSD: undefined },
  { ...fixture, provider: "codex", source: "codex-log" },
];

describe("report export", () => {
  it("exports aggregate projects per provider with the same totals and missing prices", async () => {
    const report = await generateUsageReport(exportQuery(query), { usageEvents });
    const text = serializeReport(rendererReportMapper(true)(report), query);
    expect(text).not.toMatch(/private|second/);
    const data = JSON.parse(text);
    expect(data.rows).toHaveLength(2);
    expect(data.rows[0]).toMatchObject({ project: "Project 1", totalTokens: 110, costUSD: 0.25, partialPricing: true });
    expect(data.totals).toMatchObject({ totalTokens: 165, costUSD: 0.5, partialPricing: true });
  });

  it("aggregates project exports in the worker without changing totals, labels or filters", async () => {
    const events = [...usageEvents, { ...fixture, sessionKey: "outside", occurredAt: "2025-12-01T10:00:00Z", projectName: "old" }];
    for (const provider of ["all", "claude", "codex"] as const) {
      const request = { ...query, provider, since: "2026-01-02", until: "2026-01-02" };
      const report = await runAnalyticsTask({ task: "projectExport", query: request }, { usageEvents: events });
      const direct = await generateUsageReport(exportQuery(request), { usageEvents: events });
      expect(report.rows).toHaveLength(provider === "all" ? 2 : 1);
      expect(JSON.stringify(report.rows)).not.toContain("private-session");
      for (const anonymous of [true, false]) {
        const actual = rendererReportMapper(anonymous)(report);
        const expected = rendererReportMapper(anonymous)({ ...direct, generatedAt: report.generatedAt });
        expect(serializeReport(actual, request)).toEqual(serializeReport(expected, request));
      }
    }
    await expect(runAnalyticsTask({ task: "projectExport", query: { ...query, projectLabel: "Project 2" } },
      { usageEvents: events })).rejects.toThrow("catalog");
  });

  it("escapes quotes and neutralizes spreadsheet formulas, without revealing session keys", async () => {
    const config: ExportRequest = { ...query, view: "sessions", format: "csv" };
    const report = await generateUsageReport(exportQuery(config), {
      usageEvents: [{ ...fixture, projectName: "=cmd", model: ' +SUM("1","2")' }],
    });
    const text = serializeReport(report, config);
    expect(text.startsWith("\uFEFF")).toBe(true);
    expect(text).toContain("'=cmd");
    expect(text).toContain(' +SUM(""1"",""2"")');
    expect(text).toContain("Session 1");
    expect(text).not.toContain("private-session");
    expect(text.split("\r\n")).toHaveLength(3);
  });

  it("accepts only report settings, preserving the hourly cap and exact filter", () => {
    const periods = { ...query, view: "periods", type: "hourly", projectLabel: "Project 2" } as const;
    expect(exportQuery(periods)).toMatchObject({ type: "hourly", limit: 168, projectLabel: "Project 2" });
    expect(validIpcArguments("reports:export", [periods])).toBe(true);
    for (const patch of [{ format: "exe" }, { path: "other.json" }, { since: "2026-02-30" },
      { type: "session" }, { provider: ["claude"] }, { view: "unknown" }, { since: "2026-02-02", until: "2026-01-01" }]) {
      expect(validIpcArguments("reports:export", [{ ...query, ...patch }])).toBe(false);
    }
  });
});

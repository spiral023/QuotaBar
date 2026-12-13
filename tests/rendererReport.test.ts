import { describe, expect, it } from "vitest";
import { rendererReportMapper } from "../src/reports/rendererReport";
import { generateUsageReport } from "../src/reports/reportService";
import type { PortableUsageEvent } from "../src/portable/types";

function event(provider: "claude" | "codex", name: string, model: string, costUSD?: number): PortableUsageEvent {
  return {
    id: "1".repeat(64), schemaVersion: 1, provider, source: provider === "claude" ? "claude-log" : "codex-log",
    projectName: name, sessionKey: "fixture-private-session", model,
    synthetic: false, occurredAt: "2026-03-29T22:15:00Z", inputTokens: 4, outputTokens: 2,
    cacheReadTokens: 3, cacheCreationTokens: 1, reasoningOutputTokens: 0, costUSD,
  };
}

describe("project and session drill-down", () => {
  const usageEvents = [
    event("claude", "private-name", "model-a", 1),
    event("claude", "private-name", "model-b"),
    event("codex", "private-name", "model-c", 2),
    event("codex", "private-name-alt", "model-d", 0),
    { ...event("codex", "private-name", "next-day", 5), occurredAt: "2026-03-30T22:00:00Z" },
  ];
  const query = { source: "portable", since: "2026-03-30", until: "2026-03-30",
    timezone: "Europe/Vienna", breakdown: true } as const;

  it("reconciles daily usage with sessions and marks individual unpriced models", async () => {
    const daily = await generateUsageReport({ ...query, type: "daily" }, { usageEvents });
    const details = await generateUsageReport({ ...query, type: "session" }, { usageEvents });
    expect(details.totals).toEqual(daily.totals);
    expect(details.totals).toMatchObject({ totalTokens: 40, costUSD: 3 });
    expect(details.rows).toHaveLength(3);
    const claude = details.rows.find(row => row.provider === "claude")!;
    expect(claude.partialPricing).toBe(true);
    expect(claude.modelBreakdowns!.filter(m => m.partialPricing).map(m => m.model)).toEqual(["model-b"]);
    expect(details.rows.filter(row => row.provider === "codex").every(r => !r.partialPricing)).toBe(true);
  });

  it("keeps aliases consistent across providers and removes names from the request and response", async () => {
    const present = rendererReportMapper(true);
    const report = await generateUsageReport({ ...query, type: "session", project: "private-name" }, { usageEvents });
    const safe = present(report);
    expect(JSON.stringify(safe)).not.toMatch(/private-name|fixture-private-session/);
    expect(safe.rows.map(row => row.project ?? row.directory)).toEqual(["Project 1", "Project 1"]);
    expect(new Set(safe.rows.map(row => row.session)).size).toBe(2);
    expect(rendererReportMapper(false)(report).request.project).toBe("private-name");
    const instances = await generateUsageReport({ ...query, type: "daily", instances: true }, { usageEvents });
    expect(new Set(present(instances).rows.map(row => row.project ?? row.directory)).size).toBe(2);
  });
});

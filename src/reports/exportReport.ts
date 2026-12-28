import type { ReportRequest, ReportResult, ReportRow } from "./types";
import { basenameAnySeparator } from "../shared/projectName";
import { safeModelLabel } from "./safeModelLabel";

export interface ExportRequest {
  format: "csv" | "json";
  view: "periods" | "projects" | "sessions";
  type: "daily" | "weekly" | "monthly" | "hourly";
  since?: string;
  until?: string;
  timezone: string;
  provider: "all" | "claude" | "codex";
  projectLabel?: string;
  noCost?: boolean;
}

export function exportQuery(query: ExportRequest): ReportRequest & { projectLabel?: string } {
  const periods = query.view === "periods";
  return {
    type: periods ? query.type : "session", order: "asc", provider: query.provider,
    timezone: query.timezone, since: query.since, until: query.until, projectLabel: query.projectLabel,
    ...(periods && query.type === "hourly" ? { limit: 168 } : {}),
  };
}

function metrics(row: ReportResult["totals"], noCost?: boolean, partialPricing?: boolean) {
  return {
    inputTokens: row.inputTokens, outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens, cacheCreationTokens: row.cacheCreationTokens,
    totalTokens: row.totalTokens,
    ...(noCost ? {} : { costUSD: row.costUSD, partialPricing: Boolean(partialPricing) }),
  };
}

// Never include source paths, raw session identifiers, plan changes or provider identities.
function exportRow(row: ReportRow, query: ExportRequest, index: number) {
  return {
    period: query.view === "projects" ? "" : row.bucket,
    provider: row.provider,
    project: query.view === "periods" ? query.projectLabel ?? ""
      : basenameAnySeparator(row.project ?? row.directory) ?? "Unknown project",
    session: query.view === "sessions" ? `Session ${index + 1}` : "",
    models: row.models.filter((model): model is string => typeof model === "string").map(safeModelLabel),
    ...metrics(row, query.noCost, row.partialPricing),
  };
}

function csvCell(value: unknown): string {
  let text = Array.isArray(value) ? value.join(" | ") : String(value);
  // CSV quoting alone does not prevent spreadsheet formula evaluation.
  if (typeof value !== "number" && /^(?:[\t\n\r]|[\s\p{Cc}]*[=+@-])/u.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

/** Keep first-seen order for stable aliases. No session identifiers need to cross the worker boundary. */
export function groupProjectRows(rows: ReportRow[]): ReportRow[] {
  const groups = new Map<string, ReportRow>();
  for (const row of rows) {
    const project = basenameAnySeparator(row.project ?? row.directory) ?? "Unknown project";
    const key = row.provider + ":" + (row.projectId ? "id/" + row.projectId : project);
    const group = groups.get(key);
    if (!group) groups.set(key, {
      bucket: "", project, provider: row.provider, models: row.models,
      ...(row.projectId ? { projectId: row.projectId } : {}),
      inputTokens: row.inputTokens, outputTokens: row.outputTokens,
      cacheReadTokens: row.cacheReadTokens, cacheCreationTokens: row.cacheCreationTokens,
      totalTokens: row.totalTokens, costUSD: row.costUSD, partialPricing: Boolean(row.partialPricing),
    });
    else {
      for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "totalTokens", "costUSD"] as const) {
        group[field] += row[field];
      }
      group.partialPricing ||= row.partialPricing;
      group.models = [...new Set([...group.models, ...row.models])];
    }
  }
  return [...groups.values()];
}

export function serializeReport(report: ReportResult, query: ExportRequest): string {
  const source = query.view === "projects" ? groupProjectRows(report.rows) : report.rows;
  const rows = source.map((row, i) => exportRow(row, query, i));
  if (query.view === "projects") rows.sort((a, b) => query.noCost
    ? b.totalTokens - a.totalTokens : (b.costUSD ?? 0) - (a.costUSD ?? 0));
  if (query.format === "json") {
    return JSON.stringify({
      generatedAt: report.generatedAt, view: query.view, timezone: query.timezone,
      since: query.since, until: query.until, provider: query.provider,
      resolution: query.view === "periods" ? query.type : undefined,
      totals: metrics(report.totals, query.noCost, rows.some(row => row.partialPricing)), rows,
    }, null, 2) + "\n";
  }
  const headers = rows[0] ?? { period: "", provider: "", project: "", session: "", models: [], ...metrics(report.totals, query.noCost) };
  const lines = [Object.keys(headers), ...rows.map(row => Object.values(row))];
  return "\uFEFF" + lines.map(line => line.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

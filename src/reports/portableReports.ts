import { getSharedUsageStore } from "../portable/usageStore";
import { basenameAnySeparator } from "../shared/projectName";
import { generateUsageReport, portableReadRange } from "./reportService";
import type { ReportRequest, ReportResult } from "./types";

export interface PortableReportQuery {
  request: ReportRequest;
  providers?: readonly ("claude" | "codex")[];
  /** Resolved by the main process. Null means an unknown dashboard alias. */
  projectName?: string | null;
}

/** Reuse the import worker's validated partitions. Only aggregated rows cross threads. */
export async function runPortableReports(
  { request, providers, projectName }: PortableReportQuery,
  usageStore = getSharedUsageStore(),
): Promise<ReportResult[]> {
  const query = { ...request, source: "portable" as const };
  if (!providers && projectName === undefined) return [await generateUsageReport(query, { usageStore })];
  const events = projectName === null ? [] : await usageStore.read(portableReadRange(request.since, request.until));
  const usageEvents = projectName === undefined ? events
    : events.filter(event => (basenameAnySeparator(event.projectName) ?? "Unknown project") === projectName);
  return Promise.all((providers ?? [request.provider]).map(provider =>
    generateUsageReport({ ...query, provider }, { usageEvents })));
}

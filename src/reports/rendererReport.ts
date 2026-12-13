import type { ReportResult } from "./types";

/** Aliases are local to a single response, including both halves of a batch. */
export function rendererReportMapper(anonymize: boolean) {
  const projects = new Map<string, string>();
  const sessions = new Map<string, string>();
  function alias(labels: Map<string, string>, name: string, key: string): string {
    if (!labels.has(key)) labels.set(key, `${name} ${labels.size + 1}`);
    return labels.get(key)!;
  }
  return (report: ReportResult): ReportResult => {
    if (!anonymize || !(report.request.type === "session" || report.request.instances || report.request.project)) return report;
    const request = { ...report.request };
    delete request.project;
    return {
      ...report,
      request,
      rows: report.rows.map(row => ({
        ...row,
        ...(row.project !== undefined ? { project: alias(projects, "Project", row.project) } : {}),
        ...(row.directory !== undefined ? { directory: alias(projects, "Project", row.directory) } : {}),
        ...(row.session !== undefined ? { session: alias(sessions, "Session", row.provider + ":" + row.session) } : {}),
      })),
    };
  };
}

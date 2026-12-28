import type { ReportResult } from "./types";
import { projectKey } from "../shared/projectIdentity";

/** Session aliases are local to a response. History can share project labels across requests. */
export function rendererReportMapper(anonymize: boolean, projectLabel?: (name: string, id?: string) => string,
  projectAlias?: (id: string) => string) {
  const projects = new Map<string, string>();
  const sessions = new Map<string, string>();
  function alias(labels: Map<string, string>, name: string, key: string): string {
    if (!labels.has(key)) labels.set(key, `${name} ${labels.size + 1}`);
    return labels.get(key)!;
  }
  return (report: ReportResult): ReportResult => {
    if (!(report.request.type === "session" || report.request.instances || report.request.project)) return report;
    const request = { ...report.request };
    if (anonymize) delete request.project;
    return {
      ...report, request,
      rows: report.rows.map(({ projectId, projectAlias: _alias, ...row }) => {
        const label = (name: string) => projectLabel?.(name, projectId)
          ?? (anonymize ? alias(projects, "Project", projectKey(name, projectId)) : name);
        return {
          ...row,
          ...(!anonymize && projectId && projectAlias ? { projectAlias: projectAlias(projectId) } : {}),
          ...(row.project !== undefined ? { project: label(row.project) } : {}),
          ...(row.directory !== undefined ? { directory: label(row.directory) } : {}),
          ...(anonymize && row.session !== undefined ? { session: alias(sessions, "Session", row.provider + ":" + row.session) } : {}),
        };
      }),
    };
  };
}

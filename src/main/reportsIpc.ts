import { dialog } from "electron";
import path from "node:path";
import { writeFileAtomic } from "../shared/atomicFile";
import { exportQuery, serializeReport, type ExportRequest } from "../reports/exportReport";
import type { Settings } from "../config/settings";
import { planChangePoints } from "../pricing/plan-cost";
import { runPortableReports, type PortableReportQuery } from "../reports/portableReports";
import type { ReportRequest, ReportResult } from "../reports/types";
import type { AgentMonitor } from "../usage/agentActivity";
import { ProjectCatalog } from "../reports/projectCatalog";
import { rendererReportMapper } from "../reports/rendererReport";
import { rendererIpc } from "./rendererSecurity";
import { HistoryInsights, type InsightQuery } from "./historyInsights";

const PORTABLE_DATA_PREPARING = { portableDataPreparing: true } as const;

/** Register report queries with the same readiness and sender guards as the dashboard. */
export function registerReportIpc(
  isReady: () => Promise<boolean>, runtimeSettings: () => Promise<Settings>, monitor: AgentMonitor,
  projectReport: (query: ExportRequest) => Promise<ReportResult>,
  runReports: (query: PortableReportQuery) => Promise<ReportResult[]> = runPortableReports,
): void {

    const projects = new ProjectCatalog();
    const insights = new HistoryInsights();
    let revision = 0;
    rendererIpc.handle("reports:cancel-insights", () => {
      revision++;
      insights.cancel();
    });
    rendererIpc.handle("reports:insights", async (event, query: InsightQuery) => {
      const current = ++revision;
      insights.cancel();
      if (!await isReady()) return PORTABLE_DATA_PREPARING;
      const settings = await runtimeSettings();
      await projects.load();
      if (current !== revision) return { status: "cancelled" };
      const { projectLabel, timezone, provider, since, until } = query;
      const projectName = projectLabel === undefined ? undefined : projects.resolve(projectLabel, settings.anonymizeAccounts !== false);
      const filter = { provider, timezone, since, until, projectName };
      return insights.run(query.kind === "prices" ? { kind: "prices", filter, scenario: query.scenario }
        : { kind: "turns", filter, codexHomes: settings.codexHomes }, progress => {
          if (current === revision && !event.sender.isDestroyed()) event.sender.send("reports:insight-progress", progress);
        });
    });
    rendererIpc.handle("reports:rename-project", async (_, edit: { label: string; alias: string }) => {
      await projects.load();
      const key = projects.resolve(edit.label, false);
      if (!key || !await projects.rename(edit.label, edit.alias, (await runtimeSettings()).anonymizeAccounts !== false)) return false;
      return projects.labelForFilter(key, projects, false);
    });
    rendererIpc.handle("agents:get", async () => {
      if (!await isReady()) return PORTABLE_DATA_PREPARING;
      const settings = await runtimeSettings();
      await projects.load();
      return monitor.snapshot(Date.now(), settings.notifications.rules,
        (name, id) => projects.label(name, settings.anonymizeAccounts !== false, id));
    });

    async function readReport(query: ReportRequest & { projectLabel?: string }, exportAnonymous?: boolean) {
      const { projectLabel, ...request } = query;
      await projects.load();
      const settings = await runtimeSettings();
      const anonymous = settings.anonymizeAccounts !== false;
      const projectName = projectLabel === undefined ? undefined : projects.resolve(projectLabel, anonymous);
      const [report] = await runReports({ request, projectName });
      // Resolve the filter in the dashboard's namespace before applying file privacy.
      const hideNames = exportAnonymous ?? anonymous;
      const catalog = exportAnonymous === undefined ? projects : projects.forExport();
      const label = (name: string, id?: string) => catalog.label(name, hideNames, id);
      return {
        report: rendererReportMapper(hideNames, label, exportAnonymous === undefined ? id => catalog.alias(id) : undefined)(report), settings,
        exportProject: projectName && report.rows.length ? projects.labelForFilter(projectName, catalog, hideNames) : undefined,
      };
    }

    let exporting = false;
    rendererIpc.handle("reports:export", async (_, query: ExportRequest) => {
      if (exporting) return { status: "busy" };
      exporting = true;
      try {
        if (!await isReady()) return { status: "preparing" };
        const { format, view } = query;
        let anonymous = true;
        if (view !== "periods" || query.projectLabel) {
          const choice = await dialog.showMessageBox({
            type: "question", title: "Export usage report",
            message: "How should project names appear in this file?",
            detail: "Anonymized export replaces names with numbered labels. Including project names can reveal private work. This choice applies only to this file.",
            buttons: ["Anonymized export", "Include project names", "Cancel"],
            defaultId: 0, cancelId: 2, noLink: true,
          });
          if (choice.response !== 0 && choice.response !== 1) return { status: "cancelled" };
          anonymous = choice.response === 0;
        }
        const selected = await dialog.showSaveDialog({
          title: "Export usage report", defaultPath: `QuotaBar-${view}.${format}`,
          filters: [{ name: format.toUpperCase(), extensions: [format] }],
        });
        if (selected.canceled || !selected.filePath) return { status: "cancelled" };
        if (path.extname(selected.filePath).toLowerCase() !== "." + format) return { status: "failed" };
        if (!await isReady()) return { status: "preparing" };
        // Keep project filters and the per-file privacy decision in the main process.
        await projects.load();
        const catalog = projects.forExport();
        const { report, exportProject } = view === "projects" && query.projectLabel === undefined
          ? { report: rendererReportMapper(anonymous, (name, id) => catalog.label(name, anonymous, id))(await projectReport(query)),
              exportProject: undefined }
          : await readReport(exportQuery(query), anonymous);
        if (!report.rows.length) return { status: "empty" };
        await writeFileAtomic(selected.filePath, serializeReport(report, { ...query, projectLabel: exportProject }), { mode: 0o600 });
        return { status: "saved" };
      } catch {
        return { status: "failed" };
      } finally {
        exporting = false;
      }
    });

    rendererIpc.handle("reports:get", async (_, request: ReportRequest & { projectLabel?: string }) => {
      if (!await isReady()) return PORTABLE_DATA_PREPARING;
      const { report, settings } = await readReport(request);
      const sinceDay = request.since ?? report.rows[0]?.bucket?.slice(0, 10);
      const untilDay = request.until ?? new Date().toISOString().slice(0, 10);
      const planChanges = (sinceDay && untilDay) ? [
        ...planChangePoints(settings.plans, "claude", sinceDay, untilDay),
        ...planChangePoints(settings.plans, "codex",  sinceDay, untilDay),
      ] : [];
      return { ...report, planChanges };
    });


    // The analytics tab needs the same time range split by provider. Asking
    // twice re-reads and re-adapts the whole range for each call; reading the
    // events once and building both reports from them is several times faster.
    rendererIpc.handle("reports:get-batch", async (_, request: ReportRequest & { providers?: unknown }) => {
      if (!await isReady()) return PORTABLE_DATA_PREPARING;
      const settings = await runtimeSettings();
      const providers = Array.isArray(request.providers)
        ? request.providers.filter((item): item is "claude" | "codex" => item === "claude" || item === "codex")
        : ["claude", "codex"] as const;
      const { providers: _ignored, ...base } = request;
      const reports = await runReports({ request: base, providers });
      await projects.load();
      const hide = settings.anonymizeAccounts !== false;
      const present = rendererReportMapper(hide, (name, id) => projects.label(name, hide, id));
      return Object.fromEntries(providers.map((provider, index) => [provider, present(reports[index])]));
    });
}

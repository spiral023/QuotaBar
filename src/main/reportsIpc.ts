import { dialog } from "electron";
import path from "node:path";
import { writeFileAtomic } from "../shared/atomicFile";
import { exportQuery, serializeReport, type ExportRequest } from "../reports/exportReport";
import type { Settings } from "../config/settings";
import { getSharedUsageStore } from "../portable/usageStore";
import { planChangePoints } from "../pricing/plan-cost";
import { generateUsageReport, portableReadRange } from "../reports/reportService";
import type { ReportRequest, ReportResult } from "../reports/types";
import type { AgentMonitor } from "../usage/agentActivity";
import { ProjectCatalog } from "../reports/projectCatalog";
import { rendererReportMapper } from "../reports/rendererReport";
import { rendererIpc } from "./rendererSecurity";

const PORTABLE_DATA_PREPARING = { portableDataPreparing: true } as const;

/** Register report queries with the same readiness and sender guards as the dashboard. */
export function registerReportIpc(
  isReady: () => Promise<boolean>, runtimeSettings: () => Promise<Settings>, monitor: AgentMonitor,
  projectReport: (query: ExportRequest) => Promise<ReportResult>,
): void {

    const projects = new ProjectCatalog();
    rendererIpc.handle("agents:get", async () => {
      if (!await isReady()) return PORTABLE_DATA_PREPARING;
      const settings = await runtimeSettings();
      return monitor.snapshot(Date.now(), settings.notifications.rules,
        name => projects.label(name, settings.anonymizeAccounts !== false));
    });

    async function readReport(query: ReportRequest & { projectLabel?: string }, exportAnonymous?: boolean) {
      const { projectLabel, ...request } = query;
      const settings = await runtimeSettings();
      const anonymous = settings.anonymizeAccounts !== false;
      const usageEvents = projectLabel === undefined ? undefined : projects.filter(
        await getSharedUsageStore().read(portableReadRange(request.since, request.until)), projectLabel, anonymous,
      );
      const report = await generateUsageReport({ ...request, source: "portable" }, { settings, usageEvents });
      // Resolve the filter in the dashboard's namespace before applying file privacy.
      const hideNames = exportAnonymous ?? anonymous;
      const label = (name?: string) => projects.label(name, hideNames);
      return {
        report: rendererReportMapper(hideNames, label)(report), settings,
        exportProject: usageEvents?.length ? label(usageEvents[0].projectName) : undefined,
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
        const { report, exportProject } = view === "projects" && query.projectLabel === undefined
          ? { report: rendererReportMapper(anonymous, name => projects.label(name, anonymous))(await projectReport(query)),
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
      const range = portableReadRange(base.since, base.until);
      const usageEvents = await getSharedUsageStore().read(range);
      const reports = await Promise.all(providers.map((provider) => generateUsageReport(
        { ...base, provider, source: "portable" },
        { settings, usageEvents },
      )));
      const present = rendererReportMapper(settings.anonymizeAccounts !== false);
      return Object.fromEntries(providers.map((provider, index) => [provider, present(reports[index])]));
    });
}

interface QuotaBarRendererCore {
  modelsCalc: typeof import("../tabs/models-calc");
  esc(value: string): string;
  fmtTokens(count: number): string;
  shortModelName(model: string, mode: "display"): string;
  createModelDetails(label: (row: import("../tabs/models-calc").ModelTableRow) => string): {
    renderTable(rows: import("../tabs/models-calc").ModelTableRow[]): void;
    renderBreakdowns(days: import("../tabs/models-calc").Day[]): void;
  };
  ipc: import("../../shared/rendererIpc").RendererIpc;
  isPortableDataPreparing(value: unknown): value is import("../../shared/rendererIpc").PortableDataPreparing;
  createAnalyticsData(limit?: number): import("../../shared/rendererIpc").AnalyticsDataController;
  schedulePortableDataRetry(key: string, retry: () => unknown): void;
  clearPortableDataRetry(key: string): void;
}
interface Window {
  QB: QuotaBarRendererCore;
  __QB_IPC_BRIDGE__?: import("../../shared/rendererIpc").RendererIpc;
}
declare const QB: QuotaBarRendererCore;

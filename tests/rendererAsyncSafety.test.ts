import { describe, expect, it, vi } from "vitest";
import { analytics } from "./helpers/analyticsFixture";
import { flush, rendererHarness } from "./helpers/rendererHarness";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function data(cost: number) {
  return { ...analytics, dailyBuckets: [{ date: "2026-01-01", days: 1, claudeUSD: cost, codexUSD: 0 }] };
}

function harness(responses: unknown[]) {
  const h = rendererHarness({ "reports:get": [{ rows: [] }], "analytics:get": responses, "windowHistory:get": [{ entries: [], planChanges: [] }] });
  h.run("src/renderer/shared/ipc.js");
  h.run("src/renderer/tabs/analytics.js");
  const chart = vi.fn(() => ({ destroy() {}, update() {} }));
  h.QB.charts.createLine = chart;
  const costs = () => chart.mock.calls.filter((args: unknown[]) => (args[3] as { yFormat?: string })?.yFormat === "cost")
    .map((args: unknown[]) => (args[2] as Array<{ data: number[] }>)[0].data[0]);
  return { ...h, costs };
}

describe("linked account request ordering", () => {
  it.each(["manual", "automatic"])("keeps a slow %s result and a newer manual reading", async mode => {
    const slow = deferred<unknown[]>();
    const row = (id: string, value: string) => ({ id, label: id, provider: "codex", status: "ok", metrics: [value] });
    const first = row("A", "A original");
    const second = row("B", "B original");
    const h = rendererHarness({ "accounts:get": [[first, second], slow.promise, [first, row("B", "B updated")]] });
    Object.assign(h.document, { addEventListener: vi.fn() });
    h.QB.settings = { additionalAccounts: true };
    h.QB.liveLayout = { shown: () => true, expanded: () => true, active: () => true };
    h.run("src/renderer/tabs/accounts.js");
    const list = h.document.requireElementById("linked-readings");
    await h.QB.refreshAccounts();
    const pending = h.QB.refreshAccounts(mode === "manual" ? "A" : undefined);
    await h.QB.refreshAccounts("B");
    expect(list.innerHTML).toContain("B updated");
    slow.resolve([{ ...first, status: "limited", retryAt: Date.now() + 30000 }, second]);
    await pending;
    expect(list.innerHTML).toContain("Rate limited");
    expect(list.innerHTML).toContain("B updated");
    expect(h.timers.pendingCount()).toBe(1);
    expect(h.calls).toHaveLength(3);
  });
});

describe("analytics request ordering", () => {
  it("keeps the selected range when an older response arrives last", async () => {
    const old = deferred<ReturnType<typeof data>>();
    const h = harness([() => old.promise, data(22)]);
    const initial = h.QB.renderAnalytics();
    await flush();
    const from = h.document.requireElementById("an-from");
    from.value = "2026-01-01";
    await from.emit("change"); await flush();
    expect(h.costs().at(-1)).toBe(22);
    old.resolve(data(11)); await initial; await flush();
    expect(h.costs().at(-1)).toBe(22);
  });

  it("does not render or cache a response from before invalidation", async () => {
    const old = deferred<ReturnType<typeof data>>();
    const h = harness([() => old.promise, data(33)]);
    const initial = h.QB.renderAnalytics(); await flush();
    h.QB.clearAnalyticsCache();
    old.resolve(data(11)); await initial; await flush();
    expect(h.costs()).toEqual([]);
    await h.QB.renderAnalytics();
    expect(h.costs().at(-1)).toBe(33);
  });

  it("reloads an active view when settings invalidate an outstanding request", async () => {
    const old = deferred<ReturnType<typeof data>>();
    const h = harness([() => old.promise, data(44)]);
    const initial = h.QB.renderAnalytics(); await flush();
    h.document.requireElementById("tab-live").classList.remove("active");
    h.document.requireElementById("tab-analytics").classList.add("active");
    h.QB.clearAnalyticsCache(); await flush();
    expect(h.costs().at(-1)).toBe(44);
    old.resolve(data(11)); await initial; await flush();
    expect(h.costs().at(-1)).toBe(44);
  });

  it("renders prefetched replacement data when revisiting an initialized tab", async () => {
    const h = harness([data(11), data(66)]);
    await h.QB.renderAnalytics();
    h.QB.clearAnalyticsCache(); h.QB.prefetchAnalytics(); await flush();
    await h.QB.renderAnalytics();
    expect(h.costs().at(-1)).toBe(66);
  });
});

function models(share: number) {
  return { days: [], benchmarks: {}, benchmarkIndexes: {}, pricing: {}, minModelTokenSharePct: share };
}

function modelsHarness(responses: unknown[], hourly: unknown[] = []) {
  const h = rendererHarness({ "models:get": responses, "reports:get": hourly });
  h.run("src/renderer/shared/ipc.js");
  h.run("src/renderer/tabs/models-calc.js");
  h.run("src/renderer/tabs/models-details.js");
  h.run("src/renderer/tabs/models.js");
  return h;
}

describe("models request ordering", () => {
  it("lets a failed first load retry in place without exposing the underlying error", async () => {
    const h = modelsHarness([() => { throw new Error("private diagnostic"); }, models(4)]);
    await h.QB.renderModels();
    expect(h.document.requireElementById("models-content").innerHTML).not.toContain("private diagnostic");
    await h.document.requireElementById("mod-retry").click();
    expect(h.document.requireElementById("mod-stack-source").textContent).toContain("4%");
    expect(h.calls).toHaveLength(2);
  });

  it("replaces a pending visible load without waiting for another visit", async () => {
    const old = deferred<ReturnType<typeof models>>();
    const h = modelsHarness([() => old.promise, models(6)]);
    h.document.requireElementById("tab-models").classList.add("active");
    const initial = h.QB.renderModels();
    h.QB.clearModelsCache();
    await flush();
    expect(h.document.requireElementById("mod-stack-source").textContent).toContain("6%");
    old.resolve(models(1));
    await initial;
    expect(h.calls).toHaveLength(2);
  });

  it("keeps usable days during a manual reload and retries preparing data", async () => {
    const h = modelsHarness([models(2), { portableDataPreparing: true }, models(8)]);
    await h.QB.renderModels();
    const reload = h.document.requireElementById("mod-load-btn");
    await reload.click();
    expect(reload.disabled).toBe(false);
    expect(h.document.requireElementById("mod-load-status").querySelector("span")?.textContent).toContain("Showing previous data");
    expect(h.document.requireElementById("mod-stack-source").textContent).toContain("2%");
    h.timers.advanceBy(500);
    await flush();
    expect(h.document.requireElementById("mod-stack-source").textContent).toContain("8%");
    expect(h.timers.pendingCount()).toBe(0);
  });

  it("discards a late hourly report before caching it for the next chart interaction", async () => {
    const old = deferred<{ rows: unknown[] }>();
    const h = modelsHarness([models(2), models(8)], [() => old.promise, { rows: [] }]);
    await h.QB.renderModels();
    await h.document.querySelector('#mod-agg-pills [data-agg="hourly"]')!.click();
    await h.document.requireElementById("mod-load-btn").click();
    await flush();
    old.resolve({ rows: [{ provider: "claude", bucket: "2026-01-01T10", modelBreakdowns: [
      { model: "obsolete", outputTokens: 99, totalTokens: 99 },
    ] }] });
    await flush();
    await h.document.querySelector('#mod-metric-pills [data-metric="output"]')!.click();
    await flush();
    expect(h.calls.filter(c => c === "reports:get")).toHaveLength(2);
    expect(h.document.requireElementById("mod-stack-note").hidden).toBe(false);
    expect(h.document.requireElementById("mod-legend").innerHTML).not.toContain("obsolete");
  });

  it.each(["data", "preparing", "error"])("ignores late %s after replacing a shared prefetch", async (outcome) => {
    const gate = deferred<void>();
    const h = modelsHarness([async () => {
      await gate.promise;
      if (outcome === "error") throw new Error("Old request failed");
      return outcome === "data" ? models(1) : { portableDataPreparing: true };
    }, models(7)]);
    h.QB.prefetchModels();
    const previous = h.QB.renderModels();
    h.QB.clearModelsCache();
    await h.QB.renderModels();
    const share = () => h.document.requireElementById("mod-stack-source").textContent;
    expect(share()).toContain("7%");
    gate.resolve();
    await previous;
    expect(share()).toContain("7%");
    expect(h.timers.pendingCount()).toBe(0);
    await h.QB.renderModels();
    expect(share()).toContain("7%");
    expect(h.calls.filter(c => c === "models:get")).toHaveLength(2);
  });
});

describe("update text rendering", () => {
  it("renders error and version markup as literal text", async () => {
    const totals = { fileCount: 0, totalBytes: 0, lastModifiedAt: null };
    const h = rendererHarness({
      "system:get": [{ generatedAt: "2026-01-01T00:00:00Z", totals, agents: [], categories: [], app: { totals, paths: [], variant: { label: "Development" } } }],
      "settings:get": [{}], "dataSources:get": [{}],
      "update:get-state": [{ status: "error", currentVersion: "2.4.0", error: '<strong id="injected-error">synthetic</strong>' }],
    });
    h.run("src/renderer/shared/format.js"); h.run("src/renderer/tabs/system.js");
    await h.QB.renderSystem();
    expect(h.document.getElementById("injected-error")).toBeNull();
    h.handlers.get("update:state")!({ status: "available", currentVersion: "2.4.0", newVersion: '<i id="injected-version">next</i>' });
    expect(h.document.getElementById("injected-version")).toBeNull();
  });
});

vi.mock("../src/main/rendererSecurity", async () => ({ rendererIpc: (await import("electron")).ipcMain, hardenRendererWindow: vi.fn() }));
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/config/settings";
import { getAppConfigDir } from "../src/config/paths";
import { UnsupportedManifestError } from "../src/portable/archiveManifest";

const archiveMocks = vi.hoisted(() => ({
  exportPortableData: vi.fn(),
  stagePortableImport: vi.fn(),
}));
const logMocks = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("../src/portable/archiveService", () => archiveMocks);
vi.mock("../src/main/logging", () => ({ log: logMocks, flushLogging: vi.fn(async () => {}) }));

// Mock Electron — DetailsWindowController calls ipcMain.on and may use other
// Electron APIs at import/construction time. Provide just enough surface to
// allow construction without a running Electron runtime.
vi.mock("electron", () => {
  const ipcMain = {
    on: vi.fn(),
    handle: vi.fn(),
  };
  return {
    ipcMain,
    app: {
      isPackaged: false,
      getVersion: vi.fn(() => "1.1.4"),
      getPath: vi.fn(),
      relaunch: vi.fn(),
      exit: vi.fn(),
    },
    BrowserWindow: class { },
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
    Tray: class { },
    clipboard: { writeText: vi.fn() },
    shell: { openPath: vi.fn(), openExternal: vi.fn() },
    dialog: {
      showSaveDialog: vi.fn(),
      showMessageBox: vi.fn(),
      showOpenDialog: vi.fn(),
    },
  };
});

import { app, clipboard, dialog, ipcMain, shell } from "electron";
import { preparePortableData } from "../src/main/debugBackfill";
import { DebugRecorder } from "../src/main/debugRecorder";
import {
  createAnalyticsGetRequest,
  createAnalyticsSummaryRequest,
  DetailsWindowController,
  portableDataIsReady,
} from "../src/main/detailsWindow";
import { markMigrationComplete, markMigrationFailed, markMigrationRunning } from "../src/portable/migration";
import { getSharedUsageStore, PortableUsageStore } from "../src/portable/usageStore";

let tmpDir: string;

beforeEach(async () => {
  vi.clearAllMocks();
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qb-dw-"));
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("Live dashboard boundaries", () => {
  it("only opens the two public status pages and blocks arbitrary destinations", async () => {
    new DetailsWindowController(() => null);
    const open = findIpcHandler("shell:open-url");
    for (const address of ["https://status.openai.com/", "https://status.claude.com/"]) {
      expect(await open({}, address)).toEqual({ ok: true });
      expect(shell.openExternal).toHaveBeenCalledWith(address);
    }
    for (const address of ["http://status.openai.com/", "https://status.openai.com/incident",
      "https://status.claude.com.example.invalid/", "https://status.openai.com/?extra=1"]) {
      expect(await open({}, address)).toEqual({ ok: false, error: "not_allowed" });
    }
    expect(shell.openExternal).toHaveBeenCalledTimes(2);
  });

  it("consults current status preferences before requesting a public read", async () => {
    const settings = { ...defaultSettings };
    const rows = [{ provider: "codex" as const, state: "incident" as const, checkedAt: Date.now() }];
    const readPublicStatus = vi.fn(async () => rows);
    new DetailsWindowController(() => null, undefined, undefined, {
      loadRuntimeSettings: async () => settings, readPublicStatus,
    });
    const service = findIpcHandler("service:get");
    expect(await service({})).toEqual([]);
    settings.serviceStatusEnabled = true;
    expect(await service({})).toEqual(rows);
    settings.serviceStatusEnabled = false;
    expect(await service({})).toEqual([]);
    expect(readPublicStatus).toHaveBeenCalledTimes(1);
  });

  it("sends a fresh opaque handle on reopen and keeps hidden identities out of the renderer", async () => {
    const home = vi.spyOn(os, "homedir").mockReturnValue(tmpDir);
    try {
      expect(getAppConfigDir()).toBe(path.join(tmpDir, ".quotabar-win"));
      const snap = { provider: "codex", status: "ok" as const, updatedAt: new Date().toISOString(),
        identity: { email: "work@example.invalid", accountId: "workspace-identifier" },
        windows: [{ name: "weekly" as const, usedPercent: 33 }] };
      async function open(anonymizeAccounts: boolean) {
        const send = vi.fn();
        const controller = new DetailsWindowController(() => null, undefined, undefined, {
          readAccounts: async () => [],
        });
        await controller.setupAccounts({ ...defaultSettings, anonymizeAccounts }, () => {});
        Object.assign(controller, { win: { isDestroyed: () => false, isVisible: () => true, webContents: { send } } });
        controller.notifyUpdate([snap]);
        const packet = send.mock.calls.find(args => args[0] === "quota:update")?.[1];
        expect(JSON.stringify(packet)).not.toContain("workspace-identifier");
        return packet.snapshots[0];
      }
      const visible = await open(false);
      expect(visible.identity.email).toBe("work@example.invalid");
      const handle = visible.liveAccount.handle;
      expect(await findIpcHandler("accounts:edit")({}, { handle, alias: "Office", pinned: true })).toBe(true);
      const hidden = await open(true);
      expect(JSON.stringify(hidden)).not.toMatch(/Office|@example.invalid/);
      expect(hidden.liveAccount.pinned).toBe(true);
      expect(hidden.liveAccount.handle).not.toBe(handle);
      expect(await findIpcHandler("accounts:edit")({}, { handle, pinned: false })).toBe(false);
      expect(await findIpcHandler("accounts:pin")({})).toMatchObject({ label: "Codex", source: "Primary CLI" });
      expect(snap.identity.accountId).toBe("workspace-identifier");
      expect((await open(false)).liveAccount.alias).toBe("Office");
    } finally { home.mockRestore(); }
  });
});

describe("History export privacy", () => {
  const request = { view: "periods", format: "json", provider: "all", type: "daily",
    timezone: "UTC", projectLabel: "private-name" };

  it("cancels the privacy prompt before opening a file picker", async () => {
    new DetailsWindowController(() => null, undefined, undefined, { portableDataIsReady: async () => true });
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 2, checkboxChecked: false });
    expect(await findIpcHandler("reports:export")({}, request)).toEqual({ status: "cancelled" });
    expect(dialog.showSaveDialog).not.toHaveBeenCalled();
  });

  it("anonymizes a filtered period even with visible dashboard names and resets the choice per file", async () => {
    const settings = { ...defaultSettings, anonymizeAccounts: false };
    new DetailsWindowController(() => null, undefined, undefined, {
      portableDataIsReady: async () => true, loadRuntimeSettings: async () => settings,
    });
    const read = vi.spyOn(getSharedUsageStore(), "read").mockResolvedValue(["private-name", "unrelated"].map((projectName, i) => ({
      schemaVersion: 1 as const, id: String(i).repeat(64), provider: "claude" as const, source: "claude-log" as const,
      occurredAt: "2026-01-02T12:00:00Z", projectName, sessionKey: "secret-session", synthetic: false,
      inputTokens: 10, outputTokens: 2, cacheCreationTokens: 3, cacheReadTokens: 40, reasoningOutputTokens: 0,
      model: "fixture", costUSD: 0.25,
    })));
    try {
      for (const response of [1, 0]) {
        const filePath = path.join(tmpDir, "filtered-" + response + ".json");
        vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response, checkboxChecked: false });
        vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath });
        expect(await findIpcHandler("reports:export")({}, request)).toEqual({ status: "saved" });
        expect(dialog.showMessageBox).toHaveBeenLastCalledWith(expect.objectContaining({ defaultId: 0, cancelId: 2 }));
        const text = await fs.readFile(filePath, "utf8");
        expect(text).not.toMatch(/secret-session|unrelated/);
        if (!response) expect(text).not.toContain("private-name");
        const data = JSON.parse(text);
        expect(data.rows[0].project).toEqual(response ? "private-name" : "Project 1");
        expect(data.totals.totalTokens).toBe(55);
        expect(settings.anonymizeAccounts).toBe(false);
      }
    } finally { read.mockRestore(); }
  });
});

describe("DetailsWindowController dashboard.refreshRequested", () => {
  it("emits dashboard.refreshRequested before invoking the callback", async () => {
    const recorder = new DebugRecorder({ enabled: true, logDir: tmpDir });
    const controller = new DetailsWindowController(() => null, recorder);
    const callback = vi.fn();
    (controller as unknown as { handleDashboardRefresh: (cb: () => void) => void })
      .handleDashboardRefresh(callback);
    await recorder.flush();
    expect(callback).toHaveBeenCalledOnce();
    const files = await fs.readdir(tmpDir);
    const content = await fs.readFile(path.join(tmpDir, files[0]), "utf8");
    const events = content.trim().split("\n").map((l) => JSON.parse(l));
    expect(events.some((e) => e.kind === "dashboard.refreshRequested")).toBe(true);
  });
});

describe("analytics summary worker request", () => {
  it("does not include provider history directories", () => {
    const request = createAnalyticsSummaryRequest({
      ...defaultSettings,
      claudeRoots: ["must-not-resolve"],
      codexHomes: ["must-not-resolve"],
    }, "30d", { claude: 0, codex: 0 });

    expect(request).not.toHaveProperty("claudeProjectsDirs");
    expect(request).not.toHaveProperty("codexSessionsDirs");
  });

  it("includes a stable summary period end", () => {
    const nowMs = Date.parse("2026-07-13T12:34:56.789Z");
    const request = createAnalyticsSummaryRequest(defaultSettings, "7d", { claude: 0, codex: 0 }, nowMs);

    expect(request.periodEndMs).toBe(nowMs);
    expect(request.periodStartMs).toBeLessThan(nowMs);
  });
});

describe("windowBudget:get provider inputs", () => {
  function budgetHandlerFor(runWorker: ReturnType<typeof vi.fn<(data: Record<string, unknown>) => Promise<unknown>>>): {
    controller: DetailsWindowController;
    invoke: (mode?: string) => Promise<unknown>;
  } {
    const controller = new DetailsWindowController(() => null, undefined, undefined, {
      portableDataIsReady: vi.fn(async () => true),
      runAnalyticsWorker: runWorker,
      loadRuntimeSettings: vi.fn(async () => defaultSettings),
      now: () => Date.parse("2026-09-06T00:00:00.000Z"),
    });
    const calls = (ipcMain.handle as unknown as ReturnType<typeof vi.fn>).mock.calls;
    const handler = [...calls].reverse().find((call: unknown[]) => call[0] === "windowBudget:get")?.[1] as
      ((event: unknown, request?: unknown) => Promise<unknown>);
    return { controller, invoke: mode => handler({}, mode) };
  }

  it("passes windowsPerWeek null for a weekly-only provider", async () => {
    const runWorker = vi.fn(async () => ({ perProvider: {} }));
    const { controller, invoke } = budgetHandlerFor(runWorker);
    controller.notifyUpdate([{
      provider: "codex",
      status: "ok",
      planType: "self_serve_business_prolite",
      windows: [{ name: "weekly", usedPercent: 92, resetsAt: "2026-09-12T13:11:14.000Z" }],
      windowBudget: { learning: false, weeklyOnly: true },
      updatedAt: "2026-09-06T00:00:00.000Z",
    }]);

    await invoke();

    expect(runWorker).toHaveBeenCalledWith(expect.objectContaining({
      task: "windowBudget",
      providers: [expect.objectContaining({ provider: "codex", windowsPerWeek: null, weeklyUsedPercent: 92 })],
    }));
  });

  it("still skips a provider that is only learning the ratio", async () => {
    const runWorker = vi.fn(async () => ({ perProvider: {} }));
    const { controller, invoke } = budgetHandlerFor(runWorker);
    controller.notifyUpdate([{
      provider: "claude",
      status: "ok",
      windows: [{ name: "weekly", usedPercent: 30, resetsAt: "2026-09-12T13:11:14.000Z" }],
      windowBudget: { learning: true, sampleFivePct: 12 },
      updatedAt: "2026-09-06T00:00:00.000Z",
    }]);

    await expect(invoke()).resolves.toEqual({ perProvider: {} });
    expect(runWorker).not.toHaveBeenCalled();
    await invoke("expanded");
    expect(runWorker).toHaveBeenCalledWith(expect.objectContaining({
      providers: [expect.objectContaining({ windowsPerWeek: null, weeklyUsedPercent: 30,
        measuredAt: "2026-09-06T00:00:00.000Z", stale: false })],
    }));
  });
});

describe("portable analytics readiness", () => {
  it("gates every portable endpoint before worker or store reads", async () => {
    const runWorker = vi.fn(async () => { throw new Error("portable store read must not run"); });
    new DetailsWindowController(() => null, undefined, undefined, {
      portableDataIsReady: vi.fn(async () => false),
      runAnalyticsWorker: runWorker,
    });
    const calls = (ipcMain.handle as unknown as ReturnType<typeof vi.fn>).mock.calls;
    const findHandler = (channel: string) => [...calls].reverse().find((call: unknown[]) => call[0] === channel)?.[1] as
      ((event: unknown, request?: unknown) => Promise<unknown>);
    for (const channel of [
      "agents:get",
      "reports:get",
      "analytics:summary",
      "analytics:get",
      "models:get",
      "windowBudget:get",
      "windowHistory:get",
    ]) {
      await expect(findHandler(channel)({}, undefined)).resolves.toEqual({ portableDataPreparing: true });
    }
    expect(runWorker).not.toHaveBeenCalled();
    expect(clipboard.writeText).not.toHaveBeenCalled();
  });

  it("prewarms explicit bounded usage and quota ranges only when ready", async () => {
    const runWorker = vi.fn(async () => ({}));
    const controller = new DetailsWindowController(() => null, undefined, undefined, {
      portableDataIsReady: vi.fn(async () => true),
      runAnalyticsWorker: runWorker,
      loadRuntimeSettings: vi.fn(async () => defaultSettings),
      now: () => Date.parse("2026-07-13T12:00:00.000Z"),
    });
    await controller.prewarmAnalytics();
    expect(runWorker).toHaveBeenCalledWith(expect.objectContaining({
      task: "prewarm",
      usageRange: { since: "2026-06-13T12:00:00.000Z", until: "2026-07-13T12:00:00.000Z" },
      quotaRange: { since: "2026-06-13T12:00:00.000Z", until: "2026-07-13T12:00:00.000Z" },
    }));
  });

  it("propagates real prewarm worker failures to startup", async () => {
    const controller = new DetailsWindowController(() => null, undefined, undefined, {
      portableDataIsReady: vi.fn(async () => true),
      runAnalyticsWorker: vi.fn(async () => { throw new Error("raw worker detail"); }),
      now: () => Date.parse("2026-07-13T12:00:00.000Z"),
    });

    await expect(controller.prewarmAnalytics()).rejects.toThrow("raw worker detail");
  });

  it("propagates readiness read failures to startup", async () => {
    const controller = new DetailsWindowController(() => null, undefined, undefined, {
      portableDataIsReady: vi.fn(async () => { throw new Error("read failed"); }),
      runAnalyticsWorker: vi.fn(async () => ({})),
    });

    await expect(controller.prewarmAnalytics()).rejects.toThrow("read failed");
  });

  it("rejects prewarm when revision readiness changed before the worker request", async () => {
    const runWorker = vi.fn(async () => ({}));
    const controller = new DetailsWindowController(() => null, undefined, undefined, {
      portableDataIsReady: vi.fn(async () => false),
      runAnalyticsWorker: runWorker,
    });

    await expect(controller.prewarmAnalytics()).rejects.toThrow("Portable analytics prewarm is not ready");
    expect(runWorker).not.toHaveBeenCalled();
  });

  it("persists consumer_prewarm_failed when the real controller worker rejects", async () => {
    const statePath = path.join(tmpDir, "migration-state.json");
    const store = new PortableUsageStore(tmpDir);
    const controller = new DetailsWindowController(() => null, undefined, undefined, {
      portableDataIsReady: vi.fn(async () => true),
      runAnalyticsWorker: vi.fn(async () => { throw new Error("raw worker detail"); }),
      now: () => Date.parse("2026-07-13T12:00:00.000Z"),
    });

    await expect(preparePortableData({
      beginMigration: () => markMigrationRunning(statePath),
      ingestProviderEvents: async () => ({ inserted: 0, updated: 0 }),
      readLegacyRecords: async () => [],
      reconcileLegacy: async () => ({
        storeRevision: await store.getRevision(), syntheticInserted: 0, syntheticUpdated: 0,
      }),
      readLegacyQuota: async () => [],
      migrateQuota: async () => undefined,
      completeMigration: (revision) => markMigrationComplete(statePath, revision, store),
      failMigration: (code, expectation) => markMigrationFailed(statePath, code, expectation, store),
      prewarmConsumers: () => controller.prewarmAnalytics(),
    })).rejects.toThrow("Portable data preparation failed at consumer_prewarm");
    expect(JSON.parse(await fs.readFile(statePath, "utf8"))).toMatchObject({
      status: "failed", lastError: "consumer_prewarm_failed",
    });
  });

  it("does not let an older prewarm failure overwrite a newer running migration", async () => {
    const statePath = path.join(tmpDir, "migration-state.json");
    const store = new PortableUsageStore(tmpDir);
    const revision = await store.getRevision();
    const controller = new DetailsWindowController(() => null, undefined, undefined, {
      portableDataIsReady: vi.fn(async () => true),
      runAnalyticsWorker: vi.fn(async () => {
        await markMigrationRunning(statePath, () => new Date("2026-07-13T12:00:01.000Z"));
        throw new Error("raw worker detail");
      }),
      now: () => Date.parse("2026-07-13T12:00:00.000Z"),
    });

    const result = await preparePortableData({
      beginMigration: () => markMigrationRunning(statePath),
      ingestProviderEvents: async () => ({ inserted: 0, updated: 0 }),
      readLegacyRecords: async () => [],
      reconcileLegacy: async () => ({ storeRevision: revision, syntheticInserted: 0, syntheticUpdated: 0 }),
      readLegacyQuota: async () => [],
      migrateQuota: async () => undefined,
      completeMigration: (current) => markMigrationComplete(statePath, current, store),
      failMigration: (code, expectation) => markMigrationFailed(statePath, code, expectation, store),
      prewarmConsumers: () => controller.prewarmAnalytics(),
    });

    expect(result).toEqual({ status: "superseded" });
    expect(JSON.parse(await fs.readFile(statePath, "utf8"))).toMatchObject({
      status: "running",
      updatedAt: "2026-07-13T12:00:01.000Z",
    });
    await expect(markMigrationComplete(statePath, revision, store)).resolves.toEqual({ status: "applied" });
  });

  it("treats missing, pending and malformed migration state as preparing", async () => {
    const statePath = path.join(tmpDir, "migration-state.json");
    await expect(portableDataIsReady(statePath)).resolves.toBe(false);
    await fs.writeFile(statePath, JSON.stringify({ status: "pending" }));
    await expect(portableDataIsReady(statePath)).resolves.toBe(false);
    await fs.writeFile(statePath, "not-json");
    await expect(portableDataIsReady(statePath)).resolves.toBe(false);
  });

  it("accepts a complete migration state only while its usage revision still matches", async () => {
    const statePath = path.join(tmpDir, "migration-state.json");
    const store = new PortableUsageStore(tmpDir);
    const revision = await store.getRevision();
    await fs.writeFile(statePath, JSON.stringify({
      schemaVersion: 1,
      status: "complete",
      usageMigrationVersion: 1,
      storeRevision: revision,
      updatedAt: "2026-07-13T12:00:00.000Z",
    }));
    await expect(portableDataIsReady(statePath)).resolves.toBe(true);
    await store.upsert([{
      schemaVersion: 1, id: "newer", provider: "claude", occurredAt: "2026-07-13T12:00:00.000Z",
      model: "model", sessionKey: "session", source: "claude-log", synthetic: false,
      inputTokens: 1, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, reasoningOutputTokens: 0,
    }]);
    await expect(portableDataIsReady(statePath)).resolves.toBe(false);
  });

  it("creates analytics worker requests without provider directories or debug logs", () => {
    const request = createAnalyticsGetRequest(
      defaultSettings,
      { since: "2026-07-01", until: "2026-07-13" },
      { claude: 10, codex: 20 },
      Date.parse("2026-07-13T12:00:00.000Z"),
      {},
      false,
    );
    expect(request).not.toHaveProperty("claudeProjectsDirs");
    expect(request).not.toHaveProperty("codexSessionsDirs");
    expect(request).not.toHaveProperty("logDir");
    expect(request).toMatchObject({ task: "get", since: "2026-07-01", until: "2026-07-13" });
  });

  it.each([
    ["spring-forward", "2026-03-08", "2026-03-08T05:00:00.000Z", "2026-03-09T03:59:59.999Z", 23],
    ["fall-back", "2026-11-01", "2026-11-01T04:00:00.000Z", "2026-11-02T04:59:59.999Z", 25],
  ])("bounds a New York %s custom day to its local calendar day", (_label, day, sinceIso, untilIso, hours) => {
    const request = createAnalyticsGetRequest(defaultSettings, { since: day, until: day, timeZone: "America/New_York" }, { claude: 0, codex: 0 }, Date.parse("2026-12-01T00:00:00.000Z"), {}, false);
    expect(request.usageRange).toEqual({ since: sinceIso, until: untilIso });
    expect(request.quotaRange).toEqual({ since: sinceIso, until: untilIso });
    expect((Date.parse(untilIso) + 1 - Date.parse(sinceIso)) / 3_600_000).toBe(hours);
  });

  it("includes the local evening through the exact historical custom end instant", () => {
    const request = createAnalyticsGetRequest(defaultSettings, { since: "2026-07-10", until: "2026-07-10", timeZone: "America/New_York" }, { claude: 0, codex: 0 }, Date.parse("2026-12-01T00:00:00.000Z"), {}, false);
    expect(request.usageRange).toEqual({ since: "2026-07-10T04:00:00.000Z", until: "2026-07-11T03:59:59.999Z" });
    expect(Date.parse((request.usageRange as { until: string }).until)).toBeGreaterThan(Date.parse("2026-07-11T03:00:00.000Z"));
  });

  it("allowlists worker settings without roots or unrelated configuration", () => {
    const request = createAnalyticsGetRequest({ ...defaultSettings, claudeRoots: ["C:/secret/claude"], codexHomes: ["C:/secret/codex"] }, undefined, { claude: 0, codex: 0 }, Date.now(), {}, false);
    expect(JSON.stringify(request)).not.toMatch(/claudeRoots|codexHomes|C:\/secret/);
    expect(request.settings).toEqual({ plans: defaultSettings.plans, pricingOfflineMode: defaultSettings.pricingOfflineMode, minModelTokenSharePct: defaultSettings.minModelTokenSharePct });
  });
});

describe("DetailsWindowController system IPC", () => {
  it("keeps a cancelled import separate from a pending restart", async () => {
    new DetailsWindowController(() => null);
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: true, filePaths: [] });
    await expect(findIpcHandler("system:import-portable-data")({ sender: {} }, "choose"))
      .resolves.toMatchObject({ cancelled: true });
    await expect(findIpcHandler("system:confirm-portable-import-restart")({}))
      .resolves.toMatchObject({ ok: false, error: "portable_import_restart_not_pending" });
    expect(app.relaunch).not.toHaveBeenCalled();
  });

  it("registers app metadata, system data, and path-opening handlers", () => {
    new DetailsWindowController(() => null);

    const channels = (ipcMain.handle as unknown as ReturnType<typeof vi.fn>).mock.calls
      .map((call: unknown[]) => call[0]);

    expect(channels).toContain("app:meta");
    expect(channels).toContain("system:get");
    expect(channels).toContain("system:claude-roots:suggest");
    expect(channels).toContain("system:codex-homes:suggest");
    expect(channels).toContain("system:open-path");
    expect(channels).toContain("system:export-portable-data");
    expect(channels).toContain("system:import-portable-data");
    expect(channels).toContain("system:confirm-portable-import-restart");
  });

  it.each([
    ["system:export-portable-data", "showSaveDialog"],
    ["system:import-portable-data", "showOpenDialog"],
  ] as const)("returns a stable cancellation result from %s", async (channel, dialogMethod) => {
    if (dialogMethod === "showSaveDialog") {
      vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: true, filePath: "" });
    } else {
      vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: true, filePaths: [] });
    }
    new DetailsWindowController(() => null);

    const handler = findIpcHandler(channel);

    await expect(dialogMethod === "showOpenDialog" ? handler({ sender: {} }, "choose") : handler({})).resolves.toEqual({ ok: false, cancelled: true });
    expect(archiveMocks.exportPortableData).not.toHaveBeenCalled();
    expect(archiveMocks.stagePortableImport).not.toHaveBeenCalled();
  });

  it("confirms only the last archive selected in the same window and never forwards an arbitrary path", async () => {
    const source = path.join(path.resolve("fixture"), "selected.zip");
    vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: [source] });
    new DetailsWindowController(() => null);
    const handler = findIpcHandler<{ id: number }>("system:import-portable-data");
    const event = { sender: {} };
    const first = await handler(event, "choose");
    const second = await handler(event, "choose");
    expect(first).toEqual({ ok: true, id: expect.any(Number), name: "selected.zip" });
    expect(second.id).not.toBe(first.id);
    expect(archiveMocks.stagePortableImport).not.toHaveBeenCalled();
    await expect(handler(event, first.id)).resolves.toMatchObject({ ok: false, error: "invalid_selection" });
    await expect(handler({ sender: {} }, second.id)).resolves.toMatchObject({ ok: false, error: "invalid_selection" });
    await handler(event, "discard");
    await expect(handler(event, second.id)).resolves.toMatchObject({ ok: false, error: "invalid_selection" });
    expect(archiveMocks.stagePortableImport).not.toHaveBeenCalled();
    const previous = await handler(event, "choose");
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: true, filePaths: [] });
    await expect(handler(event, "choose")).resolves.toEqual({ ok: false, cancelled: true });
    await expect(handler(event, previous.id)).resolves.toMatchObject({ ok: false, error: "invalid_selection" });
    const picked = await handler(event, "choose");
    archiveMocks.stagePortableImport.mockRejectedValueOnce(new Error("synthetic archive failure"));
    await expect(handler(event, picked.id)).resolves.toMatchObject({ ok: false, error: "portable_import_failed" });
    expect(archiveMocks.stagePortableImport).toHaveBeenCalledWith(source, expect.any(String), expect.any(String));
    expect(dialog.showOpenDialog).toHaveBeenCalledTimes(5);
  });

  it("exports portable data to the selected zip", async () => {
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath: "C:\\Exports\\QuotaBar.zip" });
    archiveMocks.exportPortableData.mockResolvedValue({
      path: "C:\\Exports\\QuotaBar.zip",
      fileCount: 4,
      totalBytes: 128,
    });
    new DetailsWindowController(() => null);

    await expect(findIpcHandler("system:export-portable-data")({})).resolves.toEqual({
      ok: true,
      path: "C:\\Exports\\QuotaBar.zip",
      fileCount: 4,
      totalBytes: 128,
    });
    expect(dialog.showSaveDialog).toHaveBeenCalledWith(expect.objectContaining({
      defaultPath: expect.stringMatching(/\.zip$/),
      filters: [{ name: "ZIP archives", extensions: ["zip"] }],
    }));
    expect(archiveMocks.exportPortableData).toHaveBeenCalledWith(
      expect.stringMatching(/\.quotabar-win$/),
      "C:\\Exports\\QuotaBar.zip",
    );
    expect(JSON.stringify(logMocks.info.mock.calls)).not.toContain("C:\\Exports");
  });

  it("returns a stable sanitized export failure and releases the archive operation", async () => {
    vi.mocked(dialog.showSaveDialog)
      .mockResolvedValueOnce({ canceled: false, filePath: "C:\\Exports\\QuotaBar.zip" })
      .mockResolvedValueOnce({ canceled: true, filePath: "" });
    archiveMocks.exportPortableData.mockRejectedValueOnce(new Error("secret-token C:\\private\\archive.zip"));
    new DetailsWindowController(() => null);

    await expect(findIpcHandler("system:export-portable-data")({})).resolves.toEqual({
      ok: false,
      error: "portable_export_failed",
      message: "Portable data export failed.",
    });
    await expect(findIpcHandler("system:export-portable-data")({})).resolves.toEqual({ ok: false, cancelled: true });
    expect(dialog.showSaveDialog).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(logMocks.warn.mock.calls)).toContain("Portable data export failed.");
    expect(JSON.stringify(logMocks.warn.mock.calls)).not.toMatch(/secret-token|private|archive\.zip/);
  });

  it("rejects restart confirmation unless a staged import is awaiting restart", async () => {
    new DetailsWindowController(() => null);

    await expect(findIpcHandler("system:confirm-portable-import-restart")({})).resolves.toEqual({
      ok: false,
      error: "portable_import_restart_not_pending",
      message: "No portable import restart is pending.",
    });
    expect(app.relaunch).not.toHaveBeenCalled();
    expect(app.exit).not.toHaveBeenCalled();
  });

  it("explains unsupported archives without forwarding the selected path or restarting", async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: ["C:\\private\\old.zip"] });
    archiveMocks.stagePortableImport.mockRejectedValueOnce(new UnsupportedManifestError());
    new DetailsWindowController(() => null);
    const handler = findIpcHandler<{ id: number }>("system:import-portable-data");
    const event = { sender: {} };
    const selection = await handler(event, "choose");
    await expect(handler(event, selection.id)).resolves.toEqual({
      ok: false, error: "unsupported_archive_version",
      message: "This archive uses an unsupported format. Choose a portable ZIP exported by this version of QuotaBar.",
    });
    expect(app.relaunch).not.toHaveBeenCalled();
  });

  it("returns a stable sanitized import failure and releases the archive operation", async () => {
    vi.mocked(dialog.showOpenDialog)
      .mockResolvedValueOnce({ canceled: false, filePaths: ["C:\\Imports\\QuotaBar.zip"] })
      .mockResolvedValueOnce({ canceled: true, filePaths: [] });
    archiveMocks.stagePortableImport.mockRejectedValueOnce(new Error("jwt-secret C:\\private\\import.zip"));
    new DetailsWindowController(() => null);

    const confirm = findIpcHandler<{ id: number }>("system:import-portable-data");
    const event = { sender: {} };
    const selection = await confirm(event, "choose");
    await expect(confirm(event, selection.id)).resolves.toEqual({
      ok: false,
      error: "portable_import_failed",
      message: "Portable data import failed.",
    });
    await expect(findIpcHandler("system:import-portable-data")({ sender: {} }, "choose")).resolves.toEqual({ ok: false, cancelled: true });
    expect(dialog.showOpenDialog).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(logMocks.warn.mock.calls)).toContain("Portable data import failed.");
    expect(JSON.stringify(logMocks.warn.mock.calls)).not.toMatch(/jwt-secret|private|import\.zip/);
  });

  it("allows only one portable archive operation at a time", async () => {
    let finishExport!: (value: { path: string; fileCount: number; totalBytes: number }) => void;
    archiveMocks.exportPortableData.mockImplementation(() => new Promise((resolve) => { finishExport = resolve; }));
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath: "C:\\Exports\\QuotaBar.zip" });
    vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: ["C:\\Imports\\QuotaBar.zip"] });
    new DetailsWindowController(() => null);

    const exporting = findIpcHandler("system:export-portable-data")({});
    await vi.waitFor(() => expect(archiveMocks.exportPortableData).toHaveBeenCalledOnce());

    await expect(findIpcHandler("system:import-portable-data")({ sender: {} }, "choose")).resolves.toEqual({
      ok: false,
      error: "archive_operation_in_progress",
      message: "Another portable archive operation is already in progress.",
    });
    expect(dialog.showOpenDialog).not.toHaveBeenCalled();
    expect(archiveMocks.stagePortableImport).not.toHaveBeenCalled();

    finishExport({ path: "C:\\Exports\\QuotaBar.zip", fileCount: 1, totalBytes: 1 });
    await exporting;
  });

  it("opens the Artificial Analysis methodology in the external browser", async () => {
    new DetailsWindowController(() => null);

    const handler = (ipcMain.handle as unknown as ReturnType<typeof vi.fn>).mock.calls
      .find((call: unknown[]) => call[0] === "shell:open-url")?.[1] as
        | ((event: unknown, url: unknown) => Promise<{ ok: boolean }>)
        | undefined;

    const result = await handler?.({}, "https://artificialanalysis.ai/methodology/intelligence-benchmarking");

    expect(result).toEqual({ ok: true });
    expect(shell.openExternal).toHaveBeenCalledWith("https://artificialanalysis.ai/methodology/intelligence-benchmarking");
  });

  it("opens the Coding Agent methodology in the external browser", async () => {
    new DetailsWindowController(() => null);

    const handler = (ipcMain.handle as unknown as ReturnType<typeof vi.fn>).mock.calls
      .find((call: unknown[]) => call[0] === "shell:open-url")?.[1] as
        | ((event: unknown, url: unknown) => Promise<{ ok: boolean }>)
        | undefined;

    const result = await handler?.({}, "https://artificialanalysis.ai/methodology/coding-agents-benchmarking");

    expect(result).toEqual({ ok: true });
    expect(shell.openExternal).toHaveBeenCalledWith("https://artificialanalysis.ai/methodology/coding-agents-benchmarking");
  });

  it("stages an import, blocks more work, then restarts only after renderer confirmation", async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: ["C:\\Imports\\QuotaBar.zip"] });
    archiveMocks.stagePortableImport.mockResolvedValue({
      path: "C:\\Imports\\QuotaBar.zip",
      backupPath: "C:\\QuotaBar Backups\\verified.zip",
      pending: true,
      fileCount: 3,
      totalBytes: 96,
    });
    new DetailsWindowController(() => null);

    const confirmImport = findIpcHandler<{ id: number }>("system:import-portable-data");
    const senderEvent = { sender: {} };
    const { id } = await confirmImport(senderEvent, "choose");
    const result = await confirmImport(senderEvent, id);

    expect(result).toEqual({
      ok: true,
      backupPath: "C:\\QuotaBar Backups\\verified.zip",
      fileCount: 3,
      totalBytes: 96,
      restartScheduled: true,
    });
    expect(archiveMocks.stagePortableImport).toHaveBeenCalledWith(
      "C:\\Imports\\QuotaBar.zip",
      expect.stringMatching(/\.quotabar-win$/),
      expect.any(String),
    );
    expect(dialog.showOpenDialog).toHaveBeenCalledWith({
      title: "Import portable data",
      filters: [{ name: "ZIP archives", extensions: ["zip"] }],
      properties: ["openFile"],
    });
    expect(app.relaunch).not.toHaveBeenCalled();
    expect(app.exit).not.toHaveBeenCalled();
    expect(JSON.stringify(logMocks.info.mock.calls)).not.toMatch(/C:\\Imports|\.quotabar-win/);

    await expect(findIpcHandler("system:export-portable-data")({})).resolves.toEqual({
      ok: false,
      error: "archive_operation_in_progress",
      message: "Another portable archive operation is already in progress.",
    });

    const restart = findIpcHandler("system:confirm-portable-import-restart");
    vi.mocked(app.relaunch).mockImplementationOnce(() => { throw new Error("private relaunch detail"); });
    const first = restart({});
    await expect(restart({})).resolves.toMatchObject({ ok: false });
    await expect(first).resolves.toEqual({
      ok: false, error: "portable_import_restart_failed", message: "Could not restart QuotaBar. Try again.",
    });
    expect(app.exit).not.toHaveBeenCalled();
    await expect(findIpcHandler("system:export-portable-data")({})).resolves.toMatchObject({
      ok: false, error: "archive_operation_in_progress",
    });

    vi.mocked(app.exit).mockImplementationOnce(() => { throw new Error("private exit detail"); });
    await expect(restart({})).resolves.toMatchObject({ ok: false, error: "portable_import_restart_failed" });
    await expect(restart({})).resolves.toEqual({ ok: true });
    expect(archiveMocks.stagePortableImport).toHaveBeenCalledOnce();
    expect(JSON.stringify(logMocks.warn.mock.calls)).not.toContain("private");
    await expect(findIpcHandler("system:confirm-portable-import-restart")({})).resolves.toMatchObject({
      ok: false,
      error: "portable_import_restart_not_pending",
    });
    expect(app.relaunch).toHaveBeenCalledTimes(2);
    expect(app.exit).toHaveBeenCalledTimes(2);
    expect(app.exit).toHaveBeenCalledWith(0);
    expect(vi.mocked(app.relaunch).mock.invocationCallOrder[1])
      .toBeLessThan(vi.mocked(app.exit).mock.invocationCallOrder[0]);
  });
});

function findIpcHandler<T = unknown>(channel: string): (event: unknown, ...args: unknown[]) => Promise<T> {
  const handler = (ipcMain.handle as unknown as ReturnType<typeof vi.fn>).mock.calls
    .findLast((call: unknown[]) => call[0] === channel)?.[1];
  if (typeof handler !== "function") throw new Error(`Missing IPC handler: ${channel}`);
  return handler as (event: unknown, ...args: unknown[]) => Promise<T>;
}

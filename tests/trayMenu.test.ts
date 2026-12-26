import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions } from "electron";
import type { UsageProvider, UsageSnapshot } from "../src/providers/types";

const mocks = vi.hoisted(() => ({
  quit: vi.fn(), openPath: vi.fn(), login: vi.fn(), startup: vi.fn(),
  template: vi.fn<(items: MenuItemConstructorOptions[]) => void>(),
}));
vi.mock("electron", () => ({
  Menu: { buildFromTemplate: mocks.template },
  app: { quit: mocks.quit, setLoginItemSettings: mocks.startup, getLoginItemSettings: () => ({ openAtLogin: true }) },
  shell: { openPath: mocks.openPath },
}));
vi.mock("../src/main/rendererSecurity", () => ({}));
vi.mock("../src/providers/claude", () => ({ openClaudeLoginTerminal: mocks.login }));
vi.mock("../src/config/paths", () => ({ getAppConfigDir: () => "config", getLogPath: () => "log" }));

import { buildTrayMenu, nativeTrayMenu } from "../src/main/menu";
import { menuBounds } from "../src/main/trayMenuWindow";

const actions = {
  refreshNow: vi.fn(async () => {}), rescanUsageData: vi.fn(async () => {}),
  rebuildMenu: vi.fn(), openDashboard: vi.fn(), installUpdate: vi.fn(),
  updateReady: true, updateVersion: "3.0.0",
};
const providers: UsageProvider[] = ["claude", "codex"].map(id => ({
  id, displayName: id === "claude" ? "Claude" : "Codex", isAvailable: async () => true,
  getAuthHint: async () => id === "codex" ? "Run the CLI" : "Click to authenticate",
  fetchUsage: async () => { throw new Error("No live provider reads"); },
}));

beforeEach(() => vi.clearAllMocks());

describe("tray menu", () => {
  it("uses the same actions for the popup and the native fallback", async () => {
    const model = await buildTrayMenu([], providers, actions);
    nativeTrayMenu(model);
    const items = mocks.template.mock.calls[0][0];
    expect(items.find(item => item.label === "Run the CLI")).toMatchObject({ enabled: false });
    expect(items.find(item => item.label === "Click to authenticate")?.click).toBe(model.actions.get("login"));
    expect(items.find(item => item.label === "Start with Windows")).toMatchObject({ type: "checkbox", checked: true });
    expect([...model.actions.keys()]).toEqual(["login", "dashboard", "refresh", "startup", "log", "rescan", "config", "install", "exit"]);
    for (const [id, run] of model.actions) {
      expect(items.filter(item => item.click === run), id).toHaveLength(1);
      run();
    }
    expect(mocks.startup).toHaveBeenCalledWith({ openAtLogin: false });
    expect(mocks.openPath.mock.calls).toEqual([["log"], ["config"]]);
    for (const fn of [actions.refreshNow, actions.rescanUsageData, actions.openDashboard, actions.installUpdate,
      actions.rebuildMenu, mocks.login, mocks.quit]) expect(fn).toHaveBeenCalledOnce();
  });

  it("retains stale, weekly-only and bonus window information without forwarding account details", async () => {
    const snapshot: UsageSnapshot = {
      provider: "codex", status: "stale", updatedAt: new Date().toISOString(),
      windows: [{ name: "weekly", usedPercent: 78 }, { name: "credits", label: "Bonus", usedPercent: 10 }],
      identity: { email: "private@example.invalid" },
      costFactor: { apiCostUSD: 39, subscriptionCostUSD: 20, factor: 1.95, isEstimate: false, label: "1.95×" },
    };
    const model = await buildTrayMenu([snapshot], [providers[1]], { ...actions, updateReady: false });
    expect(model.providers[0]).toMatchObject({
      id: "codex", login: false, status: "Stale", cost: "$39.00 (1.95×)",
      limits: [
        { label: "Weekly", percent: 78, primary: true },
        { label: "Bonus", percent: 10, primary: false },
      ],
    });
    expect(model.updated).toBe("");
    nativeTrayMenu(model);
    expect(mocks.template.mock.calls[0][0].map(item => item.label)).toEqual(expect.arrayContaining([
      "Codex · Stale", "Weekly 78%", "Bonus 10%", "API-equiv: $39.00 (1.95×)",
    ]));
    expect(JSON.stringify(model.providers)).not.toContain("private@example.invalid");
    expect(model.actions.has("login")).toBe(false);
    expect(model.actions.has("install")).toBe(false);
    expect(model.buttons.some(b => b.id === "install")).toBe(false);
  });

  it("distinguishes the weekly forecast from its reset time and keeps partial pricing visible", async () => {
    const snapshot: UsageSnapshot = {
      provider: "codex", status: "ok", updatedAt: new Date().toISOString(),
      windows: [{ name: "weekly", usedPercent: 32, resetsAt: new Date(Date.now() + 153.5 * 3600000).toISOString(),
        pace: { actualUsedPercent: 32, expectedUsedPercent: 9, stage: "farAhead",
          willLastToReset: false, deltaPercent: 23, etaSeconds: 30.5 * 3600 },
      }],
      costFactor: { apiCostUSD: 4575.13, subscriptionCostUSD: 20, factor: null, isEstimate: true, missingPricingModels: ["example"], label: "$4575.13 · Partial pricing" },
    };
    const model = await buildTrayMenu([snapshot], [providers[1]], actions);
    expect(model.providers[0]).toMatchObject({
      limits: [{ label: "Weekly", percent: 32, reset: "6d 9h" }],
      weekly: { forecast: "Runs out in 1d 6h", pace: "Far ahead (+23%)", warning: true },
      cost: "$4,575.13 · Partial pricing",
    });
    nativeTrayMenu(model);
    expect(mocks.template.mock.calls[0][0].map(item => item.label)).toEqual(expect.arrayContaining([
      "Weekly 32% · Resets in 6d 9h", "Weekly pace: Far ahead (+23%) · Runs out in 1d 6h",
    ]));
  });

  it("preserves both horizons when a five-hour limit is reached, even with no credit reading", async () => {
    const pace = { actualUsedPercent: 100, expectedUsedPercent: 69, deltaPercent: 31, stage: "farAhead" as const,
      willLastToReset: false, etaSeconds: 0 };
    const snapshot: UsageSnapshot = {
      provider: "claude", status: "ok", updatedAt: new Date().toISOString(),
      windows: [
        { name: "fiveHour", usedPercent: 100, pace },
        { name: "weekly", usedPercent: 0, pace: { ...pace, stage: "behind", actualUsedPercent: 0,
          expectedUsedPercent: 12, deltaPercent: -12, willLastToReset: true, etaSeconds: null } },
        { name: "credits", label: "Extra usage" },
      ],
    };
    const model = await buildTrayMenu([snapshot], [providers[0]], actions);
    expect(model.providers[0]).toMatchObject({
      limits: [{ percent: 100, primary: true }, { percent: 0, primary: false }, { percent: null, label: "Extra usage" }],
      shortForecast: "Limit reached", shortFirst: true,
      weekly: { pace: "Behind (−12%)", forecast: "Lasts to reset", warning: false },
    });
  });

  it("prioritizes the earliest forecast independently of the most-used window", async () => {
    const pace = { actualUsedPercent: 85, expectedUsedPercent: 76, deltaPercent: 9, stage: "ahead" as const,
      willLastToReset: false, etaSeconds: 3610 };
    const snapshot: UsageSnapshot = {
      provider: "claude", status: "ok", updatedAt: new Date().toISOString(),
      windows: [
        { name: "fiveHour", usedPercent: 85, pace },
        { name: "weekly", usedPercent: 75, pace: { ...pace, actualUsedPercent: 75, etaSeconds: 610 } },
      ],
    };
    const model = await buildTrayMenu([snapshot], [providers[0]], actions);
    expect(model.providers[0]).toMatchObject({
      limits: [{ primary: true }, { primary: false }],
      shortForecast: "Runs out in 1h", shortFirst: false,
      weekly: { forecast: "Runs out in 10m", warning: true },
    });
  });

  it("shrinks to the content and stays anchored when its height changes", () => {
    const area = { x: 0, y: 0, width: 1400, height: 900 };
    const anchor = { x: 1300, y: 900, width: 24, height: 24 };
    expect(menuBounds(area, anchor, 468)).toMatchObject({ y: 424, height: 468 });
    expect(menuBounds(area, anchor, 1200)).toMatchObject({ y: 220, height: 672 });
    expect(menuBounds(area, { ...anchor, y: 0 }, 390)).toMatchObject({ y: 32, height: 390 });
  });

  it("keeps sign-in available if an authentication hint cannot be read", async () => {
    const provider = { ...providers[0], getAuthHint: async () => { throw new Error("unavailable"); } };
    const model = await buildTrayMenu([], [provider], actions);
    expect(model.providers[0]).toMatchObject({ login: true, hint: "Sign in to Claude" });
    expect(model.actions.has("login")).toBe(true);
  });

  it("can open during startup without waiting for any authentication files", async () => {
    const getAuthHint = vi.fn(async () => "Sign in");
    const menu = await buildTrayMenu([], providers.map(p => ({ ...p, getAuthHint })), actions, { readAuthHints: false });
    expect(getAuthHint).not.toHaveBeenCalled();
    expect(menu.providers.map(p => p.hint)).toEqual(["Sign in to Claude", "Sign in to view your limits."]);
    expect(menu.actions.has("login")).toBe(true);
  });

  it.each([
    [{ x: -1600, y: 120, width: 1600, height: 900 }, { x: -10, y: 1020 }, { x: -411, y: 340, width: 411, height: 672 }],
    [{ x: 0, y: 40, width: 1920, height: 1040 }, { x: 8, y: 8 }, { x: 0, y: 40, width: 411, height: 672 }],
    [{ x: 300, y: -520, width: 380, height: 520 }, { x: 475, y: -10 }, { x: 300, y: -520, width: 380, height: 520 }],
  ])("fits the available work area on a monitor at %o", (area, anchor, result) => {
    expect(menuBounds(area, { ...anchor, width: 24, height: 24 })).toEqual(result);
  });
});

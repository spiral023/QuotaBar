import { app, Menu, MenuItemConstructorOptions, shell } from "electron";
import { effectiveWindow } from "../usage/effectiveWindow";
import { amountText, scopedNotice } from "../providers/liveLimits";
import type { TrayAccount } from "./liveAccounts";
import type { TrayCommand } from "../shared/ipcContract";
import { getAppConfigDir, getLogPath } from "../config/paths";
import { openClaudeLoginTerminal } from "../providers/claude";
import { CostFactorResult, UsageProvider, UsageSnapshot } from "../providers/types";
import { formatTimeRemaining } from "../usage/formatters";
import { PaceStage, UsagePace } from "../usage/usagePace";
import { isStartWithWindowsEnabled, setStartWithWindows } from "./autostart";

export interface MenuActions {
  refreshNow(): Promise<void>;
  rebuildMenu(): void;
  openDashboard(): void;
  rescanUsageData(): Promise<void>;
  updateReady: boolean;
  updateVersion: string | null;
  installUpdate(): void;
}

interface TrayLimit {
  label: string;
  percent: number | null;
  reset: string;
  resetTime?: string;
  primary: boolean;
}

interface TrayProvider {
  id: string;
  name: string;
  login: boolean;
  status: string;
  hint?: string;
  limits: TrayLimit[];
  notices?: string[];
  modelWarning?: "critical" | "warning";
  weekly?: { pace: string; forecast: string; warning: boolean };
  shortForecast?: string;
  shortFirst?: boolean;
  cost?: string;
}

export interface TrayMenuModel {
  pin?: TrayAccount;
  providers: TrayProvider[];
  updated: string;
  buttons: { id: TrayCommand; label: string; checked?: boolean }[];
  actions: Map<TrayCommand, () => void>;
}

function formatDuration(target: string | number): string {
  return formatTimeRemaining(target).replace(/([dh])(?=\d)/, "$1 ");
}

function formatForecast(pace: UsagePace): string {
  if (pace.willLastToReset) return "Lasts to reset";
  if (pace.etaSeconds == null) return "";
  if (pace.etaSeconds <= 0) return "Limit reached";
  return `Runs out in ${formatDuration(Date.now() + pace.etaSeconds * 1000)}`;
}

function providerUsage(id: string, name: string, snapshot: UsageSnapshot): TrayProvider {
  const effective = effectiveWindow(snapshot.windows);
  const limits = snapshot.windows.filter(win => win.name !== "credits" || !snapshot.amounts?.length).map(win => {
    const period = { fiveHour: "5-hour", weekly: "Weekly", session: "Session", monthly: "Monthly", credits: "Credits" }[win.name];
    const resetAt = win.resetsAt ? Date.parse(win.resetsAt) : NaN;
    return {
      label: win.label || period,
      percent: Number.isFinite(win.usedPercent) ? Math.round(win.usedPercent!) : null,
      reset: !Number.isFinite(resetAt) ? "" : resetAt <= Date.now() ? "Resetting" : formatDuration(resetAt),
      resetTime: Number.isFinite(resetAt) ? new Date(resetAt).toLocaleString("en-US", {
        weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      }) : undefined,
      primary: win === effective,
    };
  });
  const week = snapshot.windows.find(win => win.name === "weekly")?.pace;
  const short = snapshot.windows.find(win => win.name === "fiveHour")?.pace;
  const notice = scopedNotice(snapshot, !!effective);
  const notices = snapshot.amounts?.map(amountText) ?? [];
  if (notice) notices.unshift(notice.text + " · " + notice.period);
  const status = snapshot.status === "stale" ? "Stale" : snapshot.status === "error" ? "Unavailable"
    : limits.length || notices.length ? "" : "No readings";
  const shortEta = short && !short.willLastToReset ? short.etaSeconds : null;
  const weekEta = week && !week.willLastToReset ? week.etaSeconds : null;
  return {
    id, name, login: false, status, limits,
    ...(notices.length ? { notices } : {}),
    ...(notice && notice.usedPercent >= 80 && snapshot.status === "ok"
      ? { modelWarning: notice.usedPercent >= 95 ? "critical" : "warning" } : {}),
    weekly: week ? {
      pace: formatPace(week), forecast: formatForecast(week),
      warning: !week.willLastToReset && week.etaSeconds != null,
    } : undefined,
    shortForecast: short && shortEta != null ? formatForecast(short) : undefined,
    shortFirst: shortEta != null && (weekEta == null || shortEta <= weekEta),
    cost: snapshot.costFactor ? formatCost(snapshot.costFactor) : undefined,
  };
}

export async function buildTrayMenu(
  snapshots: UsageSnapshot[],
  providers: UsageProvider[],
  actions: MenuActions,
  { readAuthHints = true, pin }: { readAuthHints?: boolean; pin?: TrayAccount | null } = {},
): Promise<TrayMenuModel> {
  const model: TrayMenuModel = { providers: [], updated: "", buttons: [], actions: new Map() };
  if (pin) model.pin = pin;
  const byProvider = new Map(snapshots.map(snapshot => [snapshot.provider, snapshot]));
  const times: number[] = [];
  for (const provider of providers) {
    const { id, displayName: name } = provider;
    const snapshot = byProvider.get(id);
    if (!snapshot || snapshot.status === "not_authenticated") {
      const hint = readAuthHints ? await provider.getAuthHint().catch(() => null) : null;
      const login = id === "claude";
      if (login) model.actions.set("login", () => openClaudeLoginTerminal());
      model.providers.push({
        id, name, status: "Not authenticated", login, limits: [],
        hint: hint ?? (login ? "Sign in to Claude" : "Sign in to view your limits."),
      });
      continue;
    }

    model.providers.push(providerUsage(id, name, snapshot));
    if (snapshot.status === "ok") times.push(Date.parse(snapshot.updatedAt));
  }
  // Report the oldest current reading. Avoid implying that stale or missing data is fresh.
  if (times.length && times.length === providers.length && times.every(Number.isFinite)) {
    const oldest = new Date(Math.min(...times));
    if (oldest.toDateString() === new Date().toDateString()) {
      model.updated = oldest.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    }
  }

  function button(id: TrayCommand, label: string, run: () => void, checked?: boolean) {
    model.buttons.push({ id, label, checked });
    model.actions.set(id, run);
  }
  button("dashboard", "Open dashboard", () => actions.openDashboard());
  button("refresh", "Refresh now", () => void actions.refreshNow());
  button("startup", "Start with Windows", () => {
    setStartWithWindows(!isStartWithWindowsEnabled());
    actions.rebuildMenu();
  }, isStartWithWindowsEnabled());
  button("log", "Open log", () => void shell.openPath(getLogPath()));
  button("rescan", "Rescan usage data", () => void actions.rescanUsageData());
  button("config", "Open config folder", () => void shell.openPath(getAppConfigDir()));
  if (actions.updateReady) {
    const version = actions.updateVersion ? ` ${actions.updateVersion}` : "";
    button("install", `Update${version} ready · Restart now`, () => actions.installUpdate());
  }
  button("exit", "Exit", () => app.quit());
  return model;
}

// The same actions remain available through Electron's native menu if the
// custom window is unavailable, e.g. if Windows cannot create its renderer.
export function nativeTrayMenu(model: TrayMenuModel): Menu {
  const items: MenuItemConstructorOptions[] = [];
  if (model.pin) {
    const { label, source, status, metrics } = model.pin;
    const title = ["Pinned", label, source, status].filter(Boolean).join(" · ");
    items.push({ label: title.replaceAll("&", "&&"), enabled: false });
    for (const metric of metrics.slice(0, 3)) items.push({ label: metric, enabled: false });
    items.push({ type: "separator" });
  }
  for (const p of model.providers) {
    items.push({ label: p.status ? `${p.name} · ${p.status}` : p.name, enabled: false });
    if (p.hint) items.push({ label: p.hint, enabled: p.login, click: p.login ? model.actions.get("login") : undefined });
    for (const limit of p.limits) {
      const value = limit.percent == null ? "—" : `${limit.percent}%`;
      const reset = limit.reset && limit.reset !== "Resetting" ? `Resets in ${limit.reset}` : limit.reset;
      items.push({ label: [`${limit.label} ${value}`, reset].filter(Boolean).join(" · "), enabled: false });
    }
    for (const notice of p.notices ?? []) items.push({ label: notice, enabled: false });
    if (p.shortForecast) items.push({ label: `5-hour · ${p.shortForecast}`, enabled: false });
    if (p.weekly) items.push({ label: [`Weekly pace: ${p.weekly.pace}`, p.weekly.forecast].filter(Boolean).join(" · "), enabled: false });
    if (p.cost) items.push({ label: `API-equiv: ${p.cost}`, enabled: false });
    items.push({ type: "separator" });
  }
  for (const item of model.buttons) {
    if (item.id === "exit" || item.id === "install") items.push({ type: "separator" });
    items.push({ label: item.label, type: item.checked == null ? "normal" : "checkbox", checked: item.checked, click: model.actions.get(item.id) });
  }
  return Menu.buildFromTemplate(items);
}

function formatCost(cost: CostFactorResult): string {
  const amount = cost.apiCostUSD.toLocaleString("en-US", { style: "currency", currency: "USD" });
  if (cost.factor === null) {
    if (cost.apiCostUSD > 0 && cost.missingPricingModels?.length) return `${amount} · Partial pricing`;
    return cost.label;
  }
  if (cost.apiCostUSD === 0 && !cost.isEstimate) return "$0.00";
  const prefix = cost.isEstimate ? "~" : "";
  return `${prefix}${amount} (${cost.label})`;
}

function formatPace(pace: UsagePace): string {
  const STAGE_LABELS: Record<PaceStage, string> = {
    onTrack: "On track",
    slightlyAhead: "Slightly ahead",
    ahead: "Ahead",
    farAhead: "Far ahead",
    slightlyBehind: "Slightly behind",
    behind: "Behind",
    farBehind: "Far behind",
  };
  const label = STAGE_LABELS[pace.stage];
  const delta =
    pace.stage !== "onTrack"
      ? ` (${pace.deltaPercent >= 0 ? "+" : "−"}${Math.round(Math.abs(pace.deltaPercent))}%)`
      : "";
  return label + delta;
}

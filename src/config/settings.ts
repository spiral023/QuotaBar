import fs from "node:fs/promises";
import path from "node:path";
import { ensureConfigDir } from "../main/logging";
import { DEFAULT_PROVIDER_ORDER, normalizeProviderOrder } from "../providers/providerOrder";
import { getSettingsPath } from "./paths";
import { updateAppDataFile, withAppDataLock, writeAppDataFile } from "../portable/appDataLock";
import { renameWithRetry, retryTransient } from "../shared/atomicFile";
import { errnoCode } from "../shared/errors";

export type CostWindow = "7d" | "30d" | "all";
export type ViewMode = "dashboard" | "compact";

/** @deprecated Legacy flat cost config — kept for reading old settings files only. Not part of Settings. */
export type PlanCurrency = "USD" | "EUR";

export interface PlanPeriod {
  id: string;
  provider: "claude" | "codex";
  name: string;
  amount: number;        // Monatsbetrag in `currency`
  currency: PlanCurrency;
  startsAt: string;      // ISO datetime
  endsAt: string | null; // ISO datetime | null = läuft weiter
}

export interface DebugLogSettings {
  enabled: boolean;
}

// -- Proxy / Network settings ---------------------------------------------------

export type ProxyMode = "off" | "auto" | "manual";

export interface ProxySettings {
  /** off = direct; auto = HTTPS_PROXY env or local :3128 proxy; manual = fixed URL. */
  mode: ProxyMode;
  /** Proxy URL for manual mode, e.g. "http://127.0.0.1:3128". */
  url: string;
}

export const defaultProxySettings: ProxySettings = { mode: "auto", url: "" };

export function normalizeProxySettings(raw: Partial<ProxySettings> | undefined): ProxySettings {
  const r = (raw ?? {}) as Partial<ProxySettings>;
  const mode: ProxyMode = (["off", "auto", "manual"] as const).includes(r.mode as ProxyMode)
    ? (r.mode as ProxyMode)
    : defaultProxySettings.mode;
  const url = typeof r.url === "string" ? r.url.trim() : "";
  return { mode, url };
}

// ── Notification settings ────────────────────────────────────────────────────

export interface NotificationRuleBase {
  enabled: boolean;
  cooldownMinutes: number;
}

export interface NotificationRules {
  resetCreditExpiry: NotificationRuleBase;
  confirmedReset:           NotificationRuleBase;
  unexpectedReset:          NotificationRuleBase & { minPreviousPercent: number; maxNextPercent: number };
  resetSoon:                NotificationRuleBase & { minutesBeforeReset: number };
  highUsage:                NotificationRuleBase & { thresholdPercent: number };
  criticalUsage:            NotificationRuleBase & { thresholdPercent: number };
  projectedDepletion:       NotificationRuleBase & { minEarlyMinutes: number };
  farAhead:                 NotificationRuleBase & { minDeltaPercent: number };
  farBehind:                NotificationRuleBase & { minDeltaPercent: number };
  freshQuotaWorkWindow:     NotificationRuleBase & { maxUsedPercent: number };
  quotaIdleAfterReset:      NotificationRuleBase & { minutesAfterReset: number; maxUsedPercent: number };
  weeklyReserveOpportunity: NotificationRuleBase & { maxUsedPercent: number; hoursBeforeReset: number };
  rolling5hOutputSpike:     NotificationRuleBase & { baseline: string };
  rolling5hProxyLimit:      NotificationRuleBase & { thresholdPercent: number; customOutputTokenLimit: number };
  burnRateSpike:            NotificationRuleBase & { factor: number };
  cacheHitDrop:             NotificationRuleBase & { claudeThresholdPercent: number; codexThresholdPercent: number };
  expensiveModelShare:      NotificationRuleBase & { thresholdPercent: number };
  roiMilestone:             NotificationRuleBase & { milestones: number[] };
  providerDataHealth:       NotificationRuleBase & { staleMinutes: number; notifyRecovered: boolean };
  missingPlan:              NotificationRuleBase;
}

export interface NotificationSettings {
  enabled: boolean;
  quietHours: { enabled: boolean; start: string; end: string };
  minimumGapMinutes: number;
  rules: NotificationRules;
}

export const defaultNotificationRules: NotificationRules = {
  resetCreditExpiry:        { enabled: false, cooldownMinutes: 1440 },
  confirmedReset:           { enabled: true,  cooldownMinutes: 30 },
  unexpectedReset:          { enabled: true,  cooldownMinutes: 30,   minPreviousPercent: 25, maxNextPercent: 5 },
  resetSoon:                { enabled: false, cooldownMinutes: 120,  minutesBeforeReset: 10 },
  highUsage:                { enabled: true,  cooldownMinutes: 60,   thresholdPercent: 80 },
  criticalUsage:            { enabled: true,  cooldownMinutes: 60,   thresholdPercent: 95 },
  projectedDepletion:       { enabled: false, cooldownMinutes: 120,  minEarlyMinutes: 30 },
  farAhead:                 { enabled: false, cooldownMinutes: 240,  minDeltaPercent: 12 },
  farBehind:                { enabled: false, cooldownMinutes: 720,  minDeltaPercent: 12 },
  // NOTE: The history-based rules below (Phase 3) have UI toggles and config but
  // no engine implementation yet — the NotificationContext carries no historical
  // aggregates. They default to off so the app never claims protection it does not
  // provide. Flip these back on once the rules are implemented in the engine.
  freshQuotaWorkWindow:     { enabled: false, cooldownMinutes: 1440, maxUsedPercent: 20 },
  quotaIdleAfterReset:      { enabled: false, cooldownMinutes: 1440, minutesAfterReset: 60, maxUsedPercent: 10 },
  weeklyReserveOpportunity: { enabled: false, cooldownMinutes: 1440, maxUsedPercent: 40, hoursBeforeReset: 48 },
  rolling5hOutputSpike:     { enabled: false, cooldownMinutes: 180,  baseline: "p95" },
  rolling5hProxyLimit:      { enabled: false, cooldownMinutes: 180,  thresholdPercent: 80, customOutputTokenLimit: 500_000 },
  burnRateSpike:            { enabled: false, cooldownMinutes: 180,  factor: 2.0 },
  cacheHitDrop:             { enabled: false, cooldownMinutes: 1440, claudeThresholdPercent: 98, codexThresholdPercent: 90 },
  expensiveModelShare:      { enabled: false, cooldownMinutes: 1440, thresholdPercent: 10 },
  roiMilestone:             { enabled: false, cooldownMinutes: 10_080, milestones: [2, 5, 10] },
  providerDataHealth:       { enabled: false, cooldownMinutes: 60,   staleMinutes: 10, notifyRecovered: true },
  missingPlan:              { enabled: true,  cooldownMinutes: 1440 },
};

/** True only for an own key of the rule table; rejects `__proto__`, `constructor` and other inherited names. */
export function isNotificationRuleId(value: string): value is keyof NotificationRules {
  return Object.hasOwn(defaultNotificationRules, value);
}

export const defaultNotificationSettings: NotificationSettings = {
  enabled: true,
  quietHours: { enabled: false, start: "22:30", end: "08:00" },
  minimumGapMinutes: 0,
  rules: defaultNotificationRules,
};

// ── Main settings ────────────────────────────────────────────────────────────

export type LivePanel = "accounts" | "advisor" | "agents" | "stats";
export interface LiveLayout {
  hidden: LivePanel[];
  collapsed: LivePanel[];
  showCosts: boolean;
  compactStatsOpen: boolean;
}

const panels: LivePanel[] = ["accounts", "advisor", "agents", "stats"];

export function normalizeLiveLayout(value?: Partial<LiveLayout> | null): LiveLayout {
  const panelList = (raw: unknown, fallback: LivePanel[]) =>
    Array.isArray(raw) ? panels.filter(key => raw.includes(key)) : fallback;
  return {
    hidden: panelList(value?.hidden, []),
    collapsed: panelList(value?.collapsed, ["agents"]),
    showCosts: value?.showCosts !== false,
    compactStatsOpen: value?.compactStatsOpen === true,
  };
}

export interface Settings {
  additionalAccounts: boolean;
  serviceStatusEnabled: boolean;
  adaptivePolling: boolean;
  openRouterEnabled: boolean;
  deepSeekEnabled: boolean;
  budgetReservePercent: number;
  weekendWeightPercent: number;
  trackResetCredits: boolean;
  pollIntervalSeconds: number;
  providerTimeoutMs: number;
  providerOrder: string[];
  claudeRoots: string[];
  codexHomes: string[];
  plans: PlanPeriod[];
  pricingOfflineMode: boolean;
  anonymizeAccounts: boolean;
  costWindow: CostWindow;
  viewMode: ViewMode;
  insightsPanelOpen: boolean;
  liveLayout: LiveLayout;
  pinned: boolean;
  /**
   * Mindest-Token-Anteil (0–100 %), den ein Modell im aktuellen Fenster
   * erreichen muss, um beim KPI "Preis/Leistung" und im Scatter
   * "Preis vs. Intelligenz" berücksichtigt zu werden. Verhindert, dass
   * kaum genutzte Modelle (z. B. 1 % Anteil) die Wertung dominieren.
   */
  minModelTokenSharePct: number;
  debugLog: DebugLogSettings;
  proxy: ProxySettings;
  notifications: NotificationSettings;
}

export const defaultSettings: Settings = {
  additionalAccounts: false,
  serviceStatusEnabled: false,
  adaptivePolling: false,
  openRouterEnabled: false,
  deepSeekEnabled: false,
  budgetReservePercent: 0,
  weekendWeightPercent: 100,
  trackResetCredits: true,
  pollIntervalSeconds: 120,
  providerTimeoutMs: 10_000,
  providerOrder: [...DEFAULT_PROVIDER_ORDER],
  claudeRoots: [],
  codexHomes: [],
  plans: [],
  pricingOfflineMode: false,
  anonymizeAccounts: false,
  costWindow: "30d",
  viewMode: "dashboard",
  insightsPanelOpen: false,
  liveLayout: normalizeLiveLayout(),
  pinned: true,
  minModelTokenSharePct: 0,
  debugLog: { enabled: true },
  proxy: defaultProxySettings,
  notifications: defaultNotificationSettings,
};

/**
 * settings.json exists but cannot be used. Callers must not fall back to
 * defaults and write them back - that would overwrite the user's file.
 * `reason` is "corrupt" (not a JSON object) or "unreadable" (I/O error after
 * retries); the message is path-free and carries the errno code if any.
 */
export class SettingsReadError extends Error {
  readonly code?: string;

  constructor(readonly reason: "corrupt" | "unreadable", failure?: unknown) {
    const code = errnoCode(failure);
    super(`Settings file is ${reason}${code ? ` (${code})` : ""}`);
    this.name = "SettingsReadError";
    if (code) this.code = code;
  }
}

function parseStoredSettings(text: string): Partial<Settings> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SettingsReadError("corrupt");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SettingsReadError("corrupt");
  return parsed as Partial<Settings>;
}

function serializeSettings(settings: Settings): string {
  return `${JSON.stringify(normalizeSettings(settings), null, 2)}\n`;
}

/** Reads settings.json; `null` when it does not exist. Throws SettingsReadError otherwise. */
async function readStoredSettings(settingsPath: string): Promise<Partial<Settings> | null> {
  let text: string;
  try {
    text = await retryTransient(() => fs.readFile(settingsPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new SettingsReadError("unreadable", error);
  }
  return parseStoredSettings(text);
}

/**
 * Loads the settings. A missing file is created with the defaults; a corrupt
 * or unreadable file throws SettingsReadError and is never replaced here.
 */
export async function loadSettings(overrides: Partial<Settings> = {}): Promise<Settings> {
  const settingsPath = getSettingsPath();
  const result: { stored: Partial<Settings> | null } = { stored: await readStoredSettings(settingsPath) };
  if (result.stored === null) {
    await ensureConfigDir();
    // Create the defaults only if no other writer created the file meanwhile.
    await updateAppDataFile(settingsPath, (current) => {
      if (current !== null) {
        result.stored = parseStoredSettings(current);
        return null;
      }
      return serializeSettings({ ...defaultSettings, ...overrides });
    });
  }
  return normalizeSettings({ ...defaultSettings, ...result.stored, ...overrides });
}

/**
 * Atomic read-modify-write of settings.json under the app-data lock. The file
 * is re-read inside the lock; if it is corrupt or unreadable the update is
 * aborted with SettingsReadError instead of writing defaults over it.
 */
export async function updateSettings(
  update: (current: Settings) => Settings,
  options: { appDir?: string } = {},
): Promise<Settings> {
  if (!options.appDir) await ensureConfigDir();
  const settingsPath = options.appDir ? path.join(options.appDir, "settings.json") : getSettingsPath();
  const result: { saved?: Settings } = {};
  await updateAppDataFile(settingsPath, (text) => {
    const stored = text === null ? {} : parseStoredSettings(text);
    const saved = normalizeSettings(update(normalizeSettings({ ...defaultSettings, ...stored })));
    result.saved = saved;
    return serializeSettings(saved);
  });
  if (!result.saved) throw new Error("Settings update did not run");
  return result.saved;
}

/**
 * Startup recovery for a settings.json that is not valid JSON: the file is
 * moved aside to `settings.corrupt-<epoch ms>.json` (never deleted) so the app
 * can start with defaults. Returns the backup's file name, or null when the
 * file was missing or had become valid again.
 */
export async function quarantineCorruptSettings(now: () => number = Date.now): Promise<string | null> {
  const settingsPath = getSettingsPath();
  return withAppDataLock(path.dirname(settingsPath), async (): Promise<string | null> => {
    let text: string;
    try {
      text = await retryTransient(() => fs.readFile(settingsPath, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      parseStoredSettings(text);
      return null;
    } catch {
      // Still corrupt: move it aside below.
    }
    const name = `settings.corrupt-${now()}.json`;
    await renameWithRetry(settingsPath, path.join(path.dirname(settingsPath), name));
    return name;
  });
}

/**
 * Loads settings at app start. A corrupt settings.json is quarantined and
 * replaced with defaults (reported via `onRecovered`); an unreadable one
 * throws, because guessing would risk overwriting it later.
 */
export async function loadSettingsAtStartup(
  overrides: Partial<Settings> = {},
  onRecovered?: (backupName: string) => void,
): Promise<Settings> {
  try {
    return await loadSettings(overrides);
  } catch (error) {
    if (!(error instanceof SettingsReadError) || error.reason !== "corrupt") throw error;
    const backupName = await quarantineCorruptSettings();
    if (backupName) onRecovered?.(backupName);
    return await loadSettings(overrides);
  }
}

/**
 * Writes a complete settings object, refusing if the file changed while
 * waiting for the lock. Prefer updateSettings() for partial changes.
 */
export async function saveSettings(settings: Settings, options: { appDir?: string } = {}): Promise<void> {
  if (!options.appDir) await ensureConfigDir();
  const settingsPath = options.appDir ? path.join(options.appDir, "settings.json") : getSettingsPath();
  await writeAppDataFile(settingsPath, serializeSettings(settings));
}

/** Begrenzt einen Prozentwert auf 0–100; bei ungültiger Eingabe → Fallback. */
function clampPct(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(100, Math.max(0, n));
}

export function normalizeSettings(settings: Settings): Settings {
  const validWindows: CostWindow[] = ["7d", "30d", "all"];
  const costWindow: CostWindow = validWindows.includes(settings.costWindow as CostWindow)
    ? (settings.costWindow as CostWindow)
    : "30d";
  const validViewModes: ViewMode[] = ["dashboard", "compact"];
  const viewMode: ViewMode = validViewModes.includes(settings.viewMode as ViewMode)
    ? (settings.viewMode as ViewMode)
    : "dashboard";
  const ISO_RE = /^\d{4}-\d{2}-\d{2}T/;
  const validProviders = new Set(["claude", "codex"]);
  const validCurrencies = new Set(["USD", "EUR"]);
  const rawPlans = Array.isArray((settings as { plans?: unknown }).plans)
    ? ((settings as { plans: unknown[] }).plans)
    : [];
  const plans: PlanPeriod[] = rawPlans.flatMap((p) => {
    const o = (p ?? {}) as Partial<PlanPeriod>;
    if (typeof o.id !== "string" || !o.id) return [];
    if (!validProviders.has(o.provider as string)) return [];
    if (typeof o.name !== "string" || o.name.trim() === "") return [];
    if (!(Number(o.amount) >= 0)) return [];
    if (!validCurrencies.has(o.currency as string)) return [];
    if (typeof o.startsAt !== "string" || !ISO_RE.test(o.startsAt)) return [];
    const endsAt = (typeof o.endsAt === "string" && ISO_RE.test(o.endsAt)) ? o.endsAt : null;
    return [{
      id: o.id, provider: o.provider as "claude" | "codex", name: o.name.trim(),
      amount: Number(o.amount), currency: o.currency as PlanCurrency,
      startsAt: o.startsAt, endsAt,
    }];
  });
  return {
    pollIntervalSeconds: Math.max(15, Math.floor(Number(settings.pollIntervalSeconds) || defaultSettings.pollIntervalSeconds)),
    providerTimeoutMs: Math.max(1000, Math.floor(Number(settings.providerTimeoutMs) || defaultSettings.providerTimeoutMs)),
    additionalAccounts: settings.additionalAccounts === true,
    serviceStatusEnabled: settings.serviceStatusEnabled === true,
    adaptivePolling: settings.adaptivePolling === true,
    openRouterEnabled: settings.openRouterEnabled === true,
    deepSeekEnabled: settings.deepSeekEnabled === true,
    budgetReservePercent: clampPct(settings.budgetReservePercent, defaultSettings.budgetReservePercent),
    weekendWeightPercent: clampPct(settings.weekendWeightPercent, defaultSettings.weekendWeightPercent),
    trackResetCredits: settings.trackResetCredits !== false,
    providerOrder: normalizeProviderOrder(settings.providerOrder),
    claudeRoots: normalizePathList((settings as { claudeRoots?: unknown }).claudeRoots),
    codexHomes: normalizePathList((settings as { codexHomes?: unknown }).codexHomes),
    plans,
    pricingOfflineMode: Boolean(settings.pricingOfflineMode),
    anonymizeAccounts: Boolean(settings.anonymizeAccounts),
    costWindow,
    viewMode,
    insightsPanelOpen: Boolean(settings.insightsPanelOpen),
    liveLayout: normalizeLiveLayout(settings.liveLayout),
    pinned: settings.pinned !== false,
    minModelTokenSharePct: clampPct(settings.minModelTokenSharePct, defaultSettings.minModelTokenSharePct),
    debugLog: { enabled: settings.debugLog?.enabled !== false },
    proxy: normalizeProxySettings(settings.proxy),
    notifications: normalizeNotificationSettings(settings.notifications),
  };
}

function normalizePathList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || /[\0\r\n]/.test(trimmed)) continue;
    const key = process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

export function normalizeNotificationSettings(
  raw: Partial<NotificationSettings> | undefined
): NotificationSettings {
  const d = defaultNotificationSettings;
  const r = (raw ?? {}) as Partial<NotificationSettings>;
  const rawRules = (r.rules ?? {}) as Partial<NotificationRules>;
  const bounded = (value: unknown, min: number, max: number, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : fallback;
  const activityRule = (key: "burnRateSpike" | "cacheHitDrop") => ({
    enabled: rawRules[key]?.enabled === true,
    cooldownMinutes: bounded(rawRules[key]?.cooldownMinutes, 0, 10080, d.rules[key].cooldownMinutes),
  });
  const qh = (r.quietHours ?? {}) as Partial<NotificationSettings["quietHours"]>;

  const mergeRule = <T extends NotificationRuleBase>(
    def: T,
    incoming: Partial<T> | undefined
  ): T => ({ ...def, ...(incoming ?? {}) });

  return {
    enabled: r.enabled !== undefined ? Boolean(r.enabled) : d.enabled,
    quietHours: {
      enabled: qh.enabled !== undefined ? Boolean(qh.enabled) : d.quietHours.enabled,
      start: typeof qh.start === "string" ? qh.start : d.quietHours.start,
      end:   typeof qh.end   === "string" ? qh.end   : d.quietHours.end,
    },
    minimumGapMinutes: Math.max(0, Number(r.minimumGapMinutes) || d.minimumGapMinutes),
    rules: {
      resetCreditExpiry: {
        enabled: rawRules.resetCreditExpiry?.enabled === true,
        cooldownMinutes: bounded(rawRules.resetCreditExpiry?.cooldownMinutes, 0, 10080, d.rules.resetCreditExpiry.cooldownMinutes),
      },
      confirmedReset:           mergeRule(d.rules.confirmedReset,           rawRules.confirmedReset as Partial<typeof d.rules.confirmedReset>),
      unexpectedReset:          mergeRule(d.rules.unexpectedReset,          rawRules.unexpectedReset as Partial<typeof d.rules.unexpectedReset>),
      resetSoon:                mergeRule(d.rules.resetSoon,                rawRules.resetSoon as Partial<typeof d.rules.resetSoon>),
      highUsage:                mergeRule(d.rules.highUsage,                rawRules.highUsage as Partial<typeof d.rules.highUsage>),
      criticalUsage:            mergeRule(d.rules.criticalUsage,            rawRules.criticalUsage as Partial<typeof d.rules.criticalUsage>),
      projectedDepletion:       mergeRule(d.rules.projectedDepletion,       rawRules.projectedDepletion as Partial<typeof d.rules.projectedDepletion>),
      farAhead:                 mergeRule(d.rules.farAhead,                 rawRules.farAhead as Partial<typeof d.rules.farAhead>),
      farBehind:                mergeRule(d.rules.farBehind,                rawRules.farBehind as Partial<typeof d.rules.farBehind>),
      freshQuotaWorkWindow:     mergeRule(d.rules.freshQuotaWorkWindow,     rawRules.freshQuotaWorkWindow as Partial<typeof d.rules.freshQuotaWorkWindow>),
      quotaIdleAfterReset:      mergeRule(d.rules.quotaIdleAfterReset,      rawRules.quotaIdleAfterReset as Partial<typeof d.rules.quotaIdleAfterReset>),
      weeklyReserveOpportunity: mergeRule(d.rules.weeklyReserveOpportunity, rawRules.weeklyReserveOpportunity as Partial<typeof d.rules.weeklyReserveOpportunity>),
      rolling5hOutputSpike:     mergeRule(d.rules.rolling5hOutputSpike,     rawRules.rolling5hOutputSpike as Partial<typeof d.rules.rolling5hOutputSpike>),
      rolling5hProxyLimit:      mergeRule(d.rules.rolling5hProxyLimit,      rawRules.rolling5hProxyLimit as Partial<typeof d.rules.rolling5hProxyLimit>),
      burnRateSpike: {
        ...activityRule("burnRateSpike"),
        factor: bounded(rawRules.burnRateSpike?.factor, 1.1, 100, d.rules.burnRateSpike.factor),
      },
      cacheHitDrop: {
        ...activityRule("cacheHitDrop"),
        claudeThresholdPercent: bounded(rawRules.cacheHitDrop?.claudeThresholdPercent, 1, 100, d.rules.cacheHitDrop.claudeThresholdPercent),
        codexThresholdPercent: bounded(rawRules.cacheHitDrop?.codexThresholdPercent, 1, 100, d.rules.cacheHitDrop.codexThresholdPercent),
      },
      expensiveModelShare:      mergeRule(d.rules.expensiveModelShare,      rawRules.expensiveModelShare as Partial<typeof d.rules.expensiveModelShare>),
      roiMilestone:             mergeRule(d.rules.roiMilestone,             rawRules.roiMilestone as Partial<typeof d.rules.roiMilestone>),
      providerDataHealth:       mergeRule(d.rules.providerDataHealth,       rawRules.providerDataHealth as Partial<typeof d.rules.providerDataHealth>),
      missingPlan:              mergeRule(d.rules.missingPlan,              rawRules.missingPlan as Partial<typeof d.rules.missingPlan>),
    },
  };
}

/** Channels are shared by the bundled preload and the privileged receiver. */
export const invokeChannels = [
  "service:get",
  "reports:rename-project", "reports:insights", "reports:cancel-insights",
  "accounts:edit", "accounts:pin",
  "settings:get", "settings:save", "settings:test-proxy", "app:meta",
  "accounts:get", "agents:get", "reports:export", "reports:get", "reports:get-batch", "analytics:summary", "analytics:get",
  "plans:get", "plans:save", "fx:status", "dataSources:get", "models:get",
  "windowBudget:get", "windowHistory:get", "system:get", "system:portable-status",
  "system:review-usage", "system:cancel-usage-review",
  "system:export-portable-data", "system:import-portable-data",
  "system:confirm-portable-import-restart", "system:codex-homes:suggest",
  "system:claude-roots:suggest", "shell:open-url", "system:open-path",
  "system:delete-app-data", "window:set-view", "notification:history",
  "notification:test", "notification:settings:save", "update:get-state",
  "update:check", "update:quit-and-install", "onboarding:agents",
] as const;
export const sendChannels = [
  "quota:ready", "quota:refresh", "quota:recompute-cost", "window:close",
  "window:toggle-pin", "onboarding:complete", "tray:command", "tray:ready", "tray:dismiss",
] as const;
export const trayCommands = ["login", "dashboard", "refresh", "startup", "log", "rescan", "config", "install", "exit"] as const;
export type TrayCommand = typeof trayCommands[number];
export const eventChannels = ["tray:state", "quota:update", "quota:ready-ack", "window:pin-state", "window:visibility", "ui:show-tab", "update:state", "system:review-progress", "reports:insight-progress"] as const;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function boundedJson(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (value === undefined || value === null || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.length <= 4096;
  if (Array.isArray(value)) return value.length <= 1000 && value.every(item => boundedJson(item, depth + 1));
  return record(value) && Object.keys(value).length <= 100
    && Object.entries(value).every(([key, item]) => !["__proto__", "constructor", "prototype"].includes(key) && boundedJson(item, depth + 1));
}

const objectChannels = new Set([
  "settings:save", "settings:test-proxy", "notification:settings:save",
  "reports:insights", "reports:export", "reports:get", "reports:get-batch", "analytics:get", "analytics:summary", "onboarding:complete",
]);
const optionalObjectChannels = new Set(["analytics:get", "analytics:summary"]);

/** Reject malformed or oversized input before any filesystem/network side effects. */
export function validIpcArguments(channel: string, args: unknown[]): boolean {
  if (args.length > 1) return false;
  if (channel === "reports:rename-project") {
    const edit = args[0];
    return record(edit) && Object.keys(edit).length === 2 && typeof edit.label === "string" && edit.label.length > 0
      && edit.label.length <= 512 && validProjectAlias(edit.alias);
  }
  if (channel === "windowBudget:get") return !args.length || args[0] === "expanded";
  if (channel === "accounts:edit") {
    const edit = args[0];
    if (!record(edit)) return false;
    if (edit.clearPin === true) return Object.keys(edit).length === 1;
    return Object.keys(edit).every(key => ["handle", "alias", "pinned"].includes(key))
      && typeof edit.pinned === "boolean" && typeof edit.handle === "string"
      && validIpcArguments("accounts:get", [edit.handle])
      && (edit.alias === undefined || validAlias(edit.alias));
  }
  if (channel === "accounts:get") return !args.length || (typeof args[0] === "string"
    && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(args[0]));
  if (channel === "tray:ready") {
    const value = args[0];
    return record(value) && Object.keys(value).length === 2
      && typeof value.height === "number" && Number.isSafeInteger(value.height) && value.height > 0 && value.height <= 4096
      && typeof value.revision === "number" && Number.isSafeInteger(value.revision) && value.revision > 0;
  }
  if (channel === "tray:command") return typeof args[0] === "string" && (trayCommands as readonly string[]).includes(args[0]);
  if (objectChannels.has(channel)) {
    if (args.length === 0 || args[0] === undefined) return optionalObjectChannels.has(channel);
    if (!record(args[0]) || !boundedJson(args[0])) return false;
    if (channel === "onboarding:complete") return Object.keys(args[0]).every(key => key === "autostart") && typeof args[0].autostart === "boolean";
    if (channel === "analytics:summary") return args[0].costWindow === undefined || ["7d", "30d", "all"].includes(String(args[0].costWindow));
    if (channel === "analytics:get" || channel.startsWith("reports:")) {
      if (channel === "reports:insights") {
        const q = args[0];
        if (!Object.keys(q).every(key => ["kind", "scenario", "provider", "since", "until", "timezone", "projectLabel"].includes(key))
          || typeof q.timezone !== "string" || !["all", "claude", "codex"].some(value => q.provider === value)
          || (typeof q.since === "string" && typeof q.until === "string" && q.since > q.until)
          || (q.kind === "prices" ? !["original", "bundled", "standard"].some(value => q.scenario === value)
            : q.kind !== "turns" || q.scenario !== undefined)) return false;
      }
      if (channel === "reports:export") {
        const q = args[0];
        if (!Object.keys(q).every(key => ["view", "type", "provider", "format", "since", "until", "timezone", "projectLabel", "noCost"].includes(key))
          || (q.noCost !== undefined && typeof q.noCost !== "boolean")
          || (q.format !== "csv" && q.format !== "json") || typeof q.timezone !== "string"
          || !["periods", "projects", "sessions"].some(value => q.view === value)
          || !["hourly", "daily", "weekly", "monthly"].some(value => q.type === value)
          || !["claude", "codex", "all"].some(value => q.provider === value)
          || (typeof q.since === "string" && typeof q.until === "string" && q.since > q.until)) return false;
      }
      if (args[0].projectLabel !== undefined && (typeof args[0].projectLabel !== "string" || !args[0].projectLabel)) return false;
      for (const key of ["since", "until"]) {
        const value = args[0][key];
        if (value !== undefined && (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(`${value}T00:00:00Z`)) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value)) return false;
      }
      for (const key of ["timezone", "timeZone"]) {
        const zone = args[0][key];
        if (zone !== undefined) {
          if (typeof zone !== "string") return false;
          try { new Intl.DateTimeFormat("en", { timeZone: zone }); } catch { return false; }
        }
      }
    }
    return true;
  }
  if (channel === "system:import-portable-data") {
    return args[0] === "choose" || args[0] === "discard"
      || (typeof args[0] === "number" && Number.isSafeInteger(args[0]) && args[0] > 0);
  }
  if (channel === "plans:save") return Array.isArray(args[0]) && boundedJson(args[0]);
  if (channel === "system:delete-app-data") return Array.isArray(args[0]) && args[0].length <= 4 && args[0].every(group => ["cache", "logs", "state", "debug"].includes(group));
  if (channel === "window:set-view") return args[0] === "dashboard" || args[0] === "compact";
  if (channel === "shell:open-url" || channel === "system:open-path") return typeof args[0] === "string" && args[0].length > 0 && args[0].length <= 4096;
  return args.length === 0;
}

export function validProjectAlias(value: unknown): value is string {
  return validAlias(value) && !/[\\/:]/.test(value) && !/^\.{1,2}$/.test(value.trim());
}

export function validAlias(value: unknown): value is string {
  return typeof value === "string" && value.length <= 32 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value);
}

export type AccountEdit = { clearPin: true } | { handle: string; pinned: boolean; alias?: string };

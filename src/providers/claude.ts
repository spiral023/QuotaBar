import { claudeResetInventory } from "./resetInventory";
import { spawn } from "node:child_process";
import { isClaudeTokenExpired, loadClaudeCredentials, ClaudeCredentials } from "../auth/claudeAuth";
import { fetchClaudeProfile } from "../auth/claudeProfile";
import { refreshClaudeToken } from "../auth/tokenRefresh";
import { log } from "../main/logging";
import { httpFetch, requestSignal } from "../main/httpClient";
import { NotAuthenticatedError, RateLimitError, toErrorMessage } from "../shared/errors";
import { classifyFetchError } from "../usage/fetchErrorClassifier";
import { errorSnapshot, UsageProvider, UsageSnapshot, UsageWindow } from "./types";
import { claudeExtras } from "./liveLimits";
import type { ProviderSettingsLoader } from "./providerRegistry";

const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_OAUTH_BETA = "oauth-2025-04-20";

export class ClaudeProvider implements UsageProvider {
  id = "claude";
  displayName = "Claude";

  constructor(private readonly timeoutMs = 10_000, private readonly settingsLoader?: ProviderSettingsLoader) {}

  async isAvailable(): Promise<boolean> {
    return (await loadClaudeCredentials(await this.pathContext())) !== null;
  }

  async getAuthHint(): Promise<string | null> {
    return (await this.isAvailable()) ? null : "Claude: Click to authenticate...";
  }

  async fetchUsage(signal?: AbortSignal): Promise<UsageSnapshot> {
    try {
      const settings = await this.settingsLoader?.();
      let credentials = await loadClaudeCredentials({ claudeRoots: settings?.claudeRoots ?? [] });
      if (!credentials) {
        throw new NotAuthenticatedError("Claude OAuth credentials not found");
      }

      if (isClaudeTokenExpired(credentials) && credentials.refreshToken) {
        credentials = await refreshClaudeToken(credentials, this.timeoutMs, { signal });
      }

      let response = await requestClaudeUsage(credentials, this.timeoutMs, signal, settings?.trackResetCredits);
      if (response.status === 401 && credentials.refreshToken) {
        credentials = await refreshClaudeToken(credentials, this.timeoutMs, { signal });
        response = await requestClaudeUsage(credentials, this.timeoutMs, signal, settings?.trackResetCredits);
      }

      if (response.status === 401 || response.status === 403) {
        throw new NotAuthenticatedError(`Claude usage returned HTTP ${response.status}`);
      }
      if (response.status === 429) {
        const header = response.headers.get("Retry-After");
        const retryAfterMs = parseRetryAfterMs(header);
        throw new RateLimitError(retryAfterMs);
      }
      if (!response.ok) {
        throw new Error(`Claude usage returned HTTP ${response.status}`);
      }

      const payload = await response.json();
      const snapshot = normalizeClaudeUsageResponse(payload, {
        rateLimitTier: credentials.rateLimitTier
      });
      const profile = await fetchClaudeProfile(credentials.accessToken, this.timeoutMs, signal);
      if (settings?.trackResetCredits && snapshot.status === "ok") {
        const inventory = claudeResetInventory(asRecord(payload)?.cedar_ember);
        if (inventory) snapshot.resetInventory = inventory;
      }
      if (profile?.email || profile?.accountUuid) {
        snapshot.identity = { email: profile.email, accountId: profile.accountUuid };
      }
      return snapshot;
    } catch (error) {
      if (error instanceof RateLimitError) throw error;
      const status = error instanceof NotAuthenticatedError ? "not_authenticated" : "error";
      // After a cycle timeout the refresh loop already logged the failure.
      if (!signal?.aborted) log.warn(`Claude fetch failed: ${toErrorMessage(error)}`);
      return errorSnapshot("claude", toErrorMessage(error), status, classifyFetchError(error));
    }
  }

  private async pathContext(): Promise<{ claudeRoots: string[] }> {
    if (!this.settingsLoader) return { claudeRoots: [] };
    const settings = await this.settingsLoader();
    return { claudeRoots: settings.claudeRoots ?? [] };
  }
}

export function parseRetryAfterMs(header: string | null, now = new Date()): number {
  const fallbackMs = 5 * 60 * 1000;
  if (header === null) return fallbackMs;
  const trimmed = header.trim();
  if (!trimmed) return fallbackMs;

  if (/^\d+$/.test(trimmed)) {
    const delay = Number(trimmed) * 1000;
    return Number.isSafeInteger(delay) && delay > 0 && now.getTime() + delay <= 8.64e15 ? delay : fallbackMs;
  }

  const dateMs = trimmed.includes(":") ? Date.parse(trimmed) : NaN;
  if (!Number.isFinite(dateMs)) return fallbackMs;
  const deltaMs = dateMs - now.getTime();
  return deltaMs > 0 ? deltaMs : fallbackMs;
}

export function normalizeClaudeUsageResponse(input: unknown, identity: { rateLimitTier?: string } = {}): UsageSnapshot {
  const root = asRecord(input) ?? {};
  const windows: UsageWindow[] = [];

  const fiveHour = asRecord(root.fiveHour ?? root.five_hour);
  const sevenDay = asRecord(root.sevenDay ?? root.seven_day);
  const extras = claudeExtras(root);
  const extraUsage = extras.amounts?.[0];

  if (fiveHour) windows.push(toClaudeWindow(fiveHour, "fiveHour", 5 * 60 * 60));
  if (sevenDay) windows.push(toClaudeWindow(sevenDay, "weekly", 7 * 24 * 60 * 60));
  if (extraUsage) {
    const { used, limit } = extraUsage;
    if (used !== undefined && limit && limit > 0) {
      windows.push({ name: "credits", label: "Extra usage", usedPercent: Math.min(100, (used / limit) * 100) });
    }
  }

  if (!windows.some(window => window.usedPercent !== undefined) && !extras.scopedLimits && !extras.amounts) {
    return errorSnapshot("claude", "Claude usage response format is not supported", "error");
  }

  return {
    provider: "claude",
    status: "ok",
    planType: identity.rateLimitTier,
    ...extras,
    windows,
    updatedAt: new Date().toISOString()
  };
}

export function openClaudeLoginTerminal(): void {
  const command = "Write-Host 'Run claude login, then restart or refresh QuotaBar.'; Write-Host ''; claude login";
  spawn("powershell.exe", ["-NoExit", "-Command", command], {
    detached: true,
    stdio: "ignore",
    windowsHide: false
  }).unref();
}

/** Additional accounts never rotate or write CLI credentials. */
export async function readClaudeAccount(credentials: ClaudeCredentials, signal: AbortSignal): Promise<UsageSnapshot> {
  const response = await requestClaudeUsage(credentials, 8000, signal);
  if (response.status === 429) throw new RateLimitError(parseRetryAfterMs(response.headers.get("Retry-After")));
  if (!response.ok) return errorSnapshot("claude", "Account unavailable", response.status === 401 || response.status === 403 ? "not_authenticated" : "error");
  const snapshot = normalizeClaudeUsageResponse(await response.json(), credentials);
  const profile = await fetchClaudeProfile(credentials.accessToken, 3000, signal);
  if (profile) snapshot.identity = { email: profile.email, accountId: profile.accountUuid };
  return snapshot;
}

async function requestClaudeUsage(credentials: ClaudeCredentials, timeoutMs: number, signal?: AbortSignal, inventory = false): Promise<Response> {
  // Unofficial/fragile: Claude Code OAuth endpoint; schema and scope rules can change without notice.
  const response = await httpFetch(inventory ? CLAUDE_USAGE_URL + "?cedar_ember=1" : CLAUDE_USAGE_URL, {
    cache: "no-store",
    headers: {
      "Accept": "application/json",
      "Content-Type": "application/json",
      "Authorization": `Bearer ${credentials.accessToken}`,
      "anthropic-beta": CLAUDE_OAUTH_BETA,
      "User-Agent": "QuotaBar for Windows"
    },
    signal: requestSignal(timeoutMs, signal)
  });
  if (inventory && [400, 403, 404, 422].includes(response.status) && !signal?.aborted) {
    return requestClaudeUsage(credentials, timeoutMs, signal, false);
  }
  return response;
}

function toClaudeWindow(window: Record<string, unknown>, name: UsageWindow["name"], windowSeconds: number): UsageWindow {
  const used = percentFromUtilization(window.utilization);
  const resetValue = window.resetsAt ?? window.resets_at;
  const reset = typeof resetValue === "string" ? resetValue : undefined;
  return {
    name,
    windowSeconds,
    ...(typeof used === "number" ? { usedPercent: Math.max(0, Math.min(100, used)) } : {}),
    ...(reset ? { resetsAt: reset } : {})
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function numberFrom(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function percentFromUtilization(value: unknown): number | undefined {
  const num = numberFrom(value);
  if (num === undefined) return undefined;
  // Die Claude-OAuth-Usage-API liefert `utilization` als Prozentwert auf der
  // 0–100-Skala (1 = 1 %, 98 = 98 %), NICHT als 0–1-Bruch. Eine frühere
  // Heuristik multiplizierte Werte ≤ 1 mit 100, um eine vermeintliche Bruchform
  // zu unterstützen — dabei wurde ein echtes 1-%-Reading zu 100 %. Genau das
  // trat direkt nach einem 7d-Fenster-Reset auf (reale Nutzung ~1 %, angezeigt
  // 100 %), während das 5h-Fenster erst bei ~8 % stand (physikalisch kann das
  // 7d-Fenster dann nicht bei 100 % liegen). Werte werden in toClaudeWindow auf
  // [0, 100] geklemmt.
  return num;
}

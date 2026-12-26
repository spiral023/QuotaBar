import { resolveCodexCredentials, CodexCredentials } from "../auth/codexAuth";
import { log } from "../main/logging";
import { httpFetch, requestSignal } from "../main/httpClient";
import { redactObject } from "../shared/redaction";
import { NotAuthenticatedError, RateLimitError, toErrorMessage } from "../shared/errors";
import { classifyFetchError } from "../usage/fetchErrorClassifier";
import { codexResetInventory } from "./resetInventory";
import { parseRetryAfterMs } from "./claude";
import { errorSnapshot, UsageProvider, UsageSnapshot, UsageWindow } from "./types";
import type { ProviderSettingsLoader } from "./providerRegistry";

const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

export class CodexProvider implements UsageProvider {
  id = "codex";
  displayName = "Codex";
  private inventoryBackoffUntil = 0;
  private lastLoggedUsageShape: string | undefined;

  constructor(private readonly timeoutMs = 10_000, private readonly settingsLoader?: ProviderSettingsLoader) {}

  async isAvailable(): Promise<boolean> {
    return (await resolveCodexCredentials(await this.pathContext())).state === "ok";
  }

  async getAuthHint(): Promise<string | null> {
    const resolution = await resolveCodexCredentials(await this.pathContext());
    if (resolution.state === "ok") return null;
    if (resolution.state === "expired") return "Codex: Token expired — run 'codex login' to re-authenticate";
    return "Codex: Run 'codex login' to authenticate";
  }

  async fetchUsage(signal?: AbortSignal): Promise<UsageSnapshot> {
    try {
      const started = Date.now();
      const settings = await this.settingsLoader?.();
      const resolution = await resolveCodexCredentials({ codexHomes: settings?.codexHomes ?? [] });
      if (resolution.state === "expired") {
        throw new NotAuthenticatedError("Codex token expired — run 'codex login' to re-authenticate");
      }
      const credentials = resolution.credentials;
      if (!credentials) {
        throw new NotAuthenticatedError("Codex auth.json not found or has no access token");
      }

      // Unofficial/fragile: ChatGPT backend API used by Codex CLI/web; shape can change without notice.
      const response = await httpFetch(CODEX_USAGE_URL, {
        headers: buildHeaders(credentials),
        signal: requestSignal(this.timeoutMs, signal)
      });

      if (response.status === 401 || response.status === 403) {
        throw new NotAuthenticatedError(`Codex usage returned HTTP ${response.status}`);
      }
      if (response.status === 429) {
        throw new RateLimitError(parseRetryAfterMs(response.headers.get("Retry-After")));
      }
      if (!response.ok) {
        throw new Error(`Codex usage returned HTTP ${response.status}`);
      }

      const json = await response.json();
      this.logUsageShapeIfChanged(json);
      const snapshot = normalizeCodexUsageResponse(json, { accountId: credentials.accountId, email: credentials.email });
      if (settings?.trackResetCredits && snapshot.status === "ok") {
        const inline = codexResetInventory(asRecord(json)?.rate_limit_reset_credits);
        const remaining = this.timeoutMs - (Date.now() - started) - 500;
        let inventory = inline;
        if ((!inline || inline.count > inline.expiries.length) && remaining > 250
          && Date.now() >= this.inventoryBackoffUntil && !signal?.aborted) {
          // Optional, account-scoped and read-only. Never fail a quota reading
          // because the inventory service is unavailable or rate limited.
          try {
            const response = await httpFetch("https://chatgpt.com/backend-api/wham/rate-limit-reset-credits", {
              method: "GET", headers: buildHeaders(credentials), redirect: "error", cache: "no-store",
              signal: requestSignal(Math.min(1500, remaining), signal),
            });
            if (response.ok) {
              inventory = codexResetInventory(await response.json()) ?? inline;
            } else {
              this.inventoryBackoffUntil = Date.now() + (response.status === 429
                ? parseRetryAfterMs(response.headers.get("Retry-After")) : 15 * 60_000);
            }
          } catch {
            this.inventoryBackoffUntil = Date.now() + 5 * 60_000;
          }
        }
        if (inventory) snapshot.resetInventory = inventory;
      }
      return snapshot;
    } catch (error) {
      if (error instanceof RateLimitError) throw error;
      const status = error instanceof NotAuthenticatedError ? "not_authenticated" : "error";
      // After a cycle timeout the refresh loop already logged the failure.
      if (!signal?.aborted) log.warn(`Codex fetch failed: ${toErrorMessage(error)}`);
      return errorSnapshot("codex", toErrorMessage(error), status, classifyFetchError(error));
    }
  }

  private logUsageShapeIfChanged(json: unknown): void {
    const shape = summarizeShape(json);
    const key = JSON.stringify(shape);
    if (key === this.lastLoggedUsageShape) return;
    this.lastLoggedUsageShape = key;
    log.debug(`Codex usage payload shape changed: ${redactObject(shape)}`);
  }

  private async pathContext(): Promise<{ codexHomes: string[] }> {
    if (!this.settingsLoader) return { codexHomes: [] };
    const settings = await this.settingsLoader();
    return { codexHomes: settings.codexHomes ?? [] };
  }
}

export function normalizeCodexUsageResponse(input: unknown, identity: { accountId?: string; email?: string } = {}): UsageSnapshot {
  const root = asRecord(input) ?? {};
  const rateLimit = asRecord(root.rate_limit);
  const windows: UsageWindow[] = [];
  const primary = rateLimit ? asRecord(rateLimit.primary_window) : undefined;
  const secondary = rateLimit ? asRecord(rateLimit.secondary_window) : undefined;
  const credits = asRecord(root.credits);

  const rateLimitWindows = [primary, secondary]
    .map((window) => window ? toRateLimitWindow(window) : undefined)
    .filter((window): window is UsageWindow => window !== undefined);
  for (const name of ["fiveHour", "weekly"] as const) {
    const candidates = rateLimitWindows.filter((window) => window.name === name);
    if (candidates.length > 0) {
      windows.push(candidates.reduce((best, candidate) =>
        windowCompleteness(candidate) > windowCompleteness(best) ? candidate : best));
    }
  }
  if (credits && numberFrom(credits.balance) !== undefined) {
    windows.push({ name: "credits", label: "Credits", remainingPercent: undefined });
  }

  if (windows.length === 0) return { ...errorSnapshot("codex", "Codex usage response format is not supported", "error"), identity: identity.accountId || identity.email ? identity : undefined };

  return {
    provider: "codex",
    status: "ok",
    planType: stringFrom(root.plan_type),
    identity: identity.accountId || identity.email ? { accountId: identity.accountId, email: identity.email } : undefined,
    windows,
    updatedAt: new Date().toISOString()
  };
}

export async function readCodexAccount(credentials: CodexCredentials, signal: AbortSignal): Promise<UsageSnapshot> {
  const response = await httpFetch(CODEX_USAGE_URL, {
    headers: buildHeaders(credentials), signal, cache: "no-store", redirect: "error",
  });
  if (response.status === 429) throw new RateLimitError(parseRetryAfterMs(response.headers.get("Retry-After")));
  if (!response.ok) return errorSnapshot("codex", "Account unavailable", response.status === 401 || response.status === 403 ? "not_authenticated" : "error");
  return normalizeCodexUsageResponse(await response.json(), { accountId: credentials.accountId, email: credentials.email });
}

function buildHeaders(credentials: CodexCredentials): HeadersInit {
  const headers: Record<string, string> = {
    "Accept": "application/json",
    "Authorization": `Bearer ${credentials.accessToken}`,
    "User-Agent": "QuotaBar for Windows"
  };
  if (credentials.accountId) {
    headers["ChatGPT-Account-Id"] = credentials.accountId;
  }
  return headers;
}

function toRateLimitWindow(window: Record<string, unknown>): UsageWindow | undefined {
  const seconds = numberFrom(window.limit_window_seconds) ?? numberFrom(window.windowSeconds);
  const name = seconds === 18000 ? "fiveHour" : seconds === 604800 ? "weekly" : undefined;
  if (!name) return undefined;

  const used = numberFrom(window.used_percent) ?? numberFrom(window.usage_percent) ?? percentFromUtilization(window.utilization);
  const reset = normalizeReset(window.reset_at ?? window.resetsAt);
  return {
    name,
    ...(typeof used === "number" ? { usedPercent: clampPercent(used) } : {}),
    ...(reset ? { resetsAt: reset } : {}),
    ...(typeof seconds === "number" ? { windowSeconds: seconds } : {})
  };
}

function windowCompleteness(window: UsageWindow): number {
  return (window.usedPercent !== undefined ? 4 : 0)
    + (window.resetsAt !== undefined ? 2 : 0)
    + (window.windowSeconds !== undefined ? 1 : 0);
}

function normalizeReset(value: unknown): string | undefined {
  if (typeof value === "number") return new Date((value < 10_000_000_000 ? value * 1000 : value)).toISOString();
  if (typeof value === "string" && value.trim()) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  return undefined;
}

function summarizeShape(value: unknown): unknown {
  if (!value || typeof value !== "object") return typeof value;
  return Object.keys(value as Record<string, unknown>).sort();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function numberFrom(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringFrom(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function percentFromUtilization(value: unknown): number | undefined {
  const num = numberFrom(value);
  if (num === undefined) return undefined;
  // `utilization` is a percentage (0–100), not a 0–1 fraction. Values at or below
  // 1 must not be multiplied by 100; toRateLimitWindow clamps them to [0, 100].
  return num;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

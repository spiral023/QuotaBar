import { isClaudeTokenExpired, loadClaudeCredentials, readClaudeCredentialsFile } from "../auth/claudeAuth";
import { readCodexCandidates, selectCodexCredentials } from "../auth/codexAuth";
import { getClaudeCredentialPaths } from "../config/paths";
import type { Settings } from "../config/settings";
import { httpFetch } from "../main/httpClient";
import { RateLimitError } from "../shared/errors";
import { parseRetryAfterMs, readClaudeAccount } from "./claude";
import { readCodexAccount } from "./codex";
import type { UsageSnapshot } from "./types";

type Family = "claude" | "codex" | "openrouter" | "deepseek";
export interface AccountReading {
  provider: Family;
  label: string;
  status: "ok" | "unavailable" | "expired" | "missing" | "limited";
  metrics: string[];
}

function amount(value: unknown): number | undefined {
  const number = typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function balanceMetrics(provider: "openrouter" | "deepseek", input: unknown): string[] {
  const root = record(input);
  const metrics: string[] = [];
  if (provider === "openrouter") {
    const data = record(root.data);
    const left = amount(data.limit_remaining);
    const today = amount(data.usage_daily);
    const usage = amount(data.usage);
    if (left !== undefined) metrics.push(`Key limit left $${left.toFixed(2)}`);
    if (today !== undefined) metrics.push(`Today $${today.toFixed(2)}`);
    if (usage !== undefined) metrics.push(`Key usage $${usage.toFixed(2)}`);
  } else if (Array.isArray(root.balance_infos)) {
    for (const raw of root.balance_infos.slice(0, 4)) {
      const row = record(raw);
      const balance = amount(row.total_balance);
      if (balance !== undefined && (row.currency === "CNY" || row.currency === "USD")) {
        metrics.push(`Balance ${row.currency} ${balance.toFixed(2)}`);
      }
    }
    if (root.is_available === false) metrics.push("Insufficient balance");
  }
  return metrics;
}

async function balance(provider: "openrouter" | "deepseek", signal: AbortSignal): Promise<AccountReading> {
  const router = provider === "openrouter";
  const label = router ? "OpenRouter" : "DeepSeek";
  const key = process.env[router ? "OPENROUTER_API_KEY" : "DEEPSEEK_API_KEY"]?.trim();
  if (!key) return { provider, label, status: "missing", metrics: [] };
  const response = await httpFetch(router ? "https://openrouter.ai/api/v1/key" : "https://api.deepseek.com/user/balance", {
    method: "GET", signal, cache: "no-store", redirect: "error", credentials: "omit",
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
  });
  if (response.status === 429) throw new RateLimitError(parseRetryAfterMs(response.headers.get("Retry-After")));
  const metrics = response.ok ? balanceMetrics(provider, await response.json()) : [];
  return { provider, label, status: metrics.length ? "ok" : "unavailable", metrics };
}

function accountKey(identity: UsageSnapshot["identity"]): string | undefined {
  return identity?.accountId || identity?.email?.toLowerCase();
}

/** Keep secondary quotas separate from primary forecasts, notifications and history. */
async function secondary(provider: "claude" | "codex", settings: Settings, primary: UsageSnapshot | undefined,
  signal: AbortSignal, onLimit: (error: RateLimitError) => void): Promise<AccountReading[]> {
  const jobs: Array<() => Promise<UsageSnapshot>> = [];
  const seen = new Set<string>();
  const known = new Set([accountKey(primary?.identity)].filter((id): id is string => !!id));
  if (provider === "codex") {
    const candidates = await readCodexCandidates(settings);
    const selected = selectCodexCredentials(candidates);
    // An expired primary login is already represented by the main card.
    const first = selected.credentials ?? candidates.find(entry => entry.path === selected.path)?.credentials;
    if (first) {
      seen.add(first.accessToken);
      const id = accountKey(first);
      if (id) known.add(id);
    }
    const queued = new Set(known);
    for (const { credentials } of candidates.sort((a,b) => (b.credentials.expiresAt ?? 0) - (a.credentials.expiresAt ?? 0))) {
      const id = accountKey(credentials);
      if (seen.has(credentials.accessToken) || (id && queued.has(id))) continue;
      seen.add(credentials.accessToken);
      if (id) queued.add(id);
      jobs.push(() => credentials.expiresAt !== undefined && credentials.expiresAt <= Date.now()
        ? Promise.resolve({ provider, status: "not_authenticated", updatedAt: new Date().toISOString(), windows: [] })
        : readCodexAccount(credentials, signal));
    }
  } else {
    const first = await loadClaudeCredentials(settings);
    if (first) seen.add(first.accessToken);
    for (const file of getClaudeCredentialPaths(settings)) {
      if (file === first?.sourcePath) continue;
      const credentials = await readClaudeCredentialsFile(file).catch(() => null);
      if (!credentials || seen.has(credentials.accessToken)) continue;
      seen.add(credentials.accessToken);
      jobs.push(() => isClaudeTokenExpired(credentials, 0)
        ? Promise.resolve({ provider, status: "not_authenticated", updatedAt: new Date().toISOString(), windows: [] })
        : readClaudeAccount(credentials, signal));
    }
  }
  const results: AccountReading[] = [];
  const name = provider === "claude" ? "Claude" : "Codex";
  for (const run of jobs.slice(0, 4)) {
    const label = `${name} · Account ${results.length + 2}`;
    try {
      const snap = await run();
      const id = accountKey(snap.identity);
      if (id && known.has(id)) continue;
      if (id) known.add(id);
      const metrics = snap.windows.flatMap(w => {
        if ((w.name !== "weekly" && w.name !== "fiveHour") || !Number.isFinite(w.usedPercent)) return [];
        return [`${w.name === "weekly" ? "Week" : "5h"} ${w.usedPercent!.toFixed(1)}% used`];
      });
      const email = settings.anonymizeAccounts === false && snap.identity?.email;
      results.push({ provider, label: email ? `${name} · ${email}` : label,
        status: snap.status === "not_authenticated" ? "expired" : metrics.length ? "ok" : "unavailable", metrics });
    } catch (error) {
      if (error instanceof RateLimitError) {
        onLimit(error);
        results.push({ provider, label, status: "limited", metrics: [] });
        break;
      }
      results.push({ provider, label, status: "unavailable", metrics: [] });
      if (signal.aborted) break;
    }
  }
  return results;
}

export class LinkedAccounts {
  private cache?: { key: string; until: number; pending: Promise<AccountReading[]> };
  private readonly backoff = new Map<Family, number>();

  read(settings: Settings, snapshots: UsageSnapshot[]): Promise<AccountReading[]> {
    const key = JSON.stringify([settings.additionalAccounts, settings.openRouterEnabled, settings.deepSeekEnabled,
      settings.anonymizeAccounts, settings.claudeRoots, settings.codexHomes, snapshots.map(s => accountKey(s.identity))]);
    if (this.cache?.key === key && this.cache.until > Date.now()) return this.cache.pending;
    const providers: Family[] = [];
    if (settings.additionalAccounts) providers.push("claude", "codex");
    if (settings.openRouterEnabled) providers.push("openrouter");
    if (settings.deepSeekEnabled) providers.push("deepseek");
    const pending = Promise.all(providers.map(async (provider): Promise<AccountReading[]> => {
      const label = { claude: "Claude", codex: "Codex", openrouter: "OpenRouter", deepseek: "DeepSeek" }[provider];
      if ((this.backoff.get(provider) ?? 0) > Date.now()) return [{ provider, label, status: "limited", metrics: [] }];
      const signal = AbortSignal.timeout(Math.min(12000, settings.providerTimeoutMs));
      try {
        if (provider === "openrouter" || provider === "deepseek") return [await balance(provider, signal)];
        return await secondary(provider, settings, snapshots.find(s => s.provider === provider), signal,
          error => this.backoff.set(provider, Date.now() + error.retryAfterMs));
      } catch (error) {
        const limited = error instanceof RateLimitError;
        if (limited) this.backoff.set(provider, Date.now() + error.retryAfterMs);
        return [{ provider, label, status: limited ? "limited" : "unavailable", metrics: [] }];
      }
    })).then(results => results.flat());
    this.cache = { key, until: Date.now() + 60000, pending };
    return pending;
  }
}

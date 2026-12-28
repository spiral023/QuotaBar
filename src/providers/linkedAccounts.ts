import { createHash, randomUUID } from "node:crypto";
import { isClaudeTokenExpired, loadClaudeCredentials, readClaudeCredentialsFile } from "../auth/claudeAuth";
import { readCodexCandidates, selectCodexCredentials } from "../auth/codexAuth";
import { getClaudeCredentialPaths } from "../config/paths";
import type { Settings } from "../config/settings";
import { httpFetch } from "../main/httpClient";
import { RateLimitError } from "../shared/errors";
import { parseRetryAfterMs, readClaudeAccount } from "./claude";
import { readCodexAccount } from "./codex";
import type { UsageSnapshot } from "./types";
import { amountText, formatLimit, limitPeriod } from "./liveLimits";

type Family = "claude" | "codex" | "openrouter" | "deepseek";
export interface AccountReading {
  liveAccount?: LiveAccount;
  id?: string;
  measuredAt?: number;
  retryAt?: number;
  provider: Family;
  label: string;
  status: "ok" | "unavailable" | "expired" | "missing" | "limited";
  metrics: string[];
}

export interface LiveAccount {
  handle: string;
  alias?: string;
  pinned: boolean;
}

// Keep even opaque identifiers out of browser messages, exports and logs.
const bindings = new WeakMap<AccountReading, string>();
export function bindAccount(row: AccountReading, key?: string): AccountReading {
  if (key) bindings.set(row, key);
  return row;
}
export function bindingFor(row: AccountReading) {
  return bindings.get(row);
}

export function loginBinding(provider: string, identity?: UsageSnapshot["identity"]) {
  if (provider !== "codex" && provider !== "claude") return;
  const id = typeof identity?.accountId === "string" ? identity.accountId.trim() : "";
  const email = typeof identity?.email === "string" ? identity.email.trim().toLowerCase() : "";
  // A workspace ID can be shared by multiple users. Qualify it with the login
  // when available, and never fall back to a position or display label.
  if (!id && !email) return;
  return cacheKey(provider, JSON.stringify([id, email]));
}

export function quotaMetrics(snap: UsageSnapshot): string[] {
  const metrics = snap.windows.flatMap(w => {
    if ((w.name !== "weekly" && w.name !== "fiveHour") || !Number.isFinite(w.usedPercent)) return [];
    return [`${w.name === "weekly" ? "Week" : "5h"} ${w.usedPercent!.toFixed(1)}% used`];
  });
  for (const limit of snap.scopedLimits ?? []) {
    metrics.push(limit.label + " " + limitPeriod(limit.windowSeconds) + " " + formatLimit(limit.usedPercent) + " used");
  }
  for (const amount of snap.amounts ?? []) metrics.push(amountText(amount));
  return metrics;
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

async function balance(provider: "openrouter" | "deepseek", key: string, signal: AbortSignal): Promise<AccountReading> {
  const router = provider === "openrouter";
  const label = router ? "OpenRouter" : "DeepSeek";
  if (!key) return { provider, label, status: "missing", metrics: [] };
  const response = await httpFetch(router ? "https://openrouter.ai/api/v1/key" : "https://api.deepseek.com/user/balance", {
    method: "GET", signal, cache: "no-store", redirect: "error", credentials: "omit",
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
  });
  if (response.status === 429) throw new RateLimitError(parseRetryAfterMs(response.headers.get("Retry-After")));
  const metrics = response.ok ? balanceMetrics(provider, await response.json()) : [];
  return { provider, label, status: metrics.length ? "ok" : "unavailable", metrics };
}

interface Job {
  key: string;
  binding?: string;
  provider: Family;
  run(signal: AbortSignal): Promise<Measurement>;
}

interface Measurement {
  status: AccountReading["status"];
  metrics: string[];
  identity?: UsageSnapshot["identity"];
}

interface Entry {
  id: string;
  binding?: string;
  pending?: Promise<void>;
  value?: Measurement;
  measuredAt?: number;
  retryAt?: number;
  nextPollAt: number;
}

// Keep identifiers in the main process. The renderer only receives a random handle.
function cacheKey(provider: Family, secret: string): string {
  return provider + ":" + createHash("sha256").update(secret).digest("hex");
}

function quotaJob(provider: "claude" | "codex", key: string, expired: boolean,
  fetch: (signal: AbortSignal) => Promise<UsageSnapshot>): Job {
  return { provider, key, async run(signal) {
    if (expired) return { status: "expired", metrics: [] };
    const snap = await fetch(signal);
    const metrics = quotaMetrics(snap);
    const status = snap.status === "not_authenticated" ? "expired" : metrics.length ? "ok" : "unavailable";
    return { status, metrics, identity: snap.identity };
  } };
}

async function secondary(provider: "claude" | "codex", settings: Settings, known: Set<string>): Promise<Job[]> {
  const jobs: Job[] = [];
  const seen = new Set<string>();
  if (provider === "codex") {
    const candidates = await readCodexCandidates(settings);
    const selected = selectCodexCredentials(candidates);
    // An expired primary login is already represented by the main card.
    const first = selected.credentials ?? candidates.find(entry => entry.path === selected.path)?.credentials;
    if (first) {
      seen.add(first.accessToken);
      const id = loginBinding(provider, first);
      if (id) known.add(id);
    }
    const queued = new Set(known);
    for (const { credentials } of candidates.sort((a,b) => (b.credentials.expiresAt ?? 0) - (a.credentials.expiresAt ?? 0))) {
      const id = loginBinding(provider, credentials);
      if (seen.has(credentials.accessToken) || (id && queued.has(id))) continue;
      seen.add(credentials.accessToken);
      if (id) queued.add(id);
      const job = quotaJob(provider, cacheKey(provider, JSON.stringify([credentials.accountId, credentials.accessToken])),
        credentials.expiresAt !== undefined && credentials.expiresAt <= Date.now(), signal => readCodexAccount(credentials, signal));
      job.binding = loginBinding(provider, credentials);
      jobs.push(job);
      if (jobs.length === 4) break;
    }
  } else {
    const first = await loadClaudeCredentials(settings);
    if (first) seen.add(first.accessToken);
    for (const file of getClaudeCredentialPaths(settings)) {
      if (file === first?.sourcePath) continue;
      const credentials = await readClaudeCredentialsFile(file).catch(() => null);
      if (!credentials || seen.has(credentials.accessToken)) continue;
      seen.add(credentials.accessToken);
      jobs.push(quotaJob(provider, cacheKey(provider, credentials.accessToken),
        isClaudeTokenExpired(credentials, 0), signal => readClaudeAccount(credentials, signal)));
      if (jobs.length === 4) break;
    }
  }
  return jobs;
}

const names = { claude: "Claude", codex: "Codex", openrouter: "OpenRouter", deepseek: "DeepSeek" };

export class LinkedAccounts {
  private readonly cache = new Map<string, Entry>();
  private generation = 0;
  private readonly stop = new AbortController();

  shutdown(): void {
    this.stop.abort();
    this.cache.clear();
  }

  private async measure(entry: Entry, job: Job, timeoutMs: number): Promise<void> {
    let value: Measurement;
    entry.retryAt = undefined;
    try {
      const timeout = AbortSignal.timeout(Math.min(12000, timeoutMs));
      value = await job.run(AbortSignal.any([timeout, this.stop.signal]));
    } catch (error) {
      if (error instanceof RateLimitError) entry.retryAt = Date.now() + error.retryAfterMs;
      value = { status: entry.retryAt ? "limited" : "unavailable", metrics: [] };
    }
    if (this.stop.signal.aborted) return;
    const now = Date.now();
    entry.nextPollAt = entry.retryAt ?? now + 60000;
    if (value.status === "ok") {
      entry.value = value;
      entry.binding = loginBinding(job.provider, value.identity) ?? job.binding;
      entry.measuredAt = now;
    } else if (value.status === "expired" || value.status === "missing") {
      entry.value = { status: value.status, metrics: [] };
      entry.measuredAt = undefined;
    } else {
      entry.value = { ...entry.value, status: value.status, metrics: entry.value?.metrics ?? [] };
    }
  }

  private async readOne(job: Job, settings: Settings, refresh?: string): Promise<Entry | undefined> {
    let entry = this.cache.get(job.key);
    if (!entry) {
      if (refresh) return;
      // Some providers identify a login locally, before the first successful
      // response. A cooldown on that request still belongs to the saved pin.
      entry = { id: randomUUID(), nextPollAt: 0, binding: job.binding };
      this.cache.set(job.key, entry);
    }
    const now = Date.now();
    const requested = refresh ? refresh === entry.id : now >= entry.nextPollAt;
    if (requested && !entry.pending && now >= (entry.retryAt ?? 0)) {
      const current = entry;
      entry.pending = this.measure(entry, job, settings.providerTimeoutMs)
        .finally(() => { current.pending = undefined; });
    }
    if (!refresh || refresh === entry.id) await entry.pending;
    return entry;
  }

  async read(settings: Settings, snapshots: UsageSnapshot[], refresh?: string, onlyPinned?: string): Promise<AccountReading[]> {
    if (this.stop.signal.aborted) return [];
    const generation = ++this.generation;
    const providers: Family[] = [];
    if (settings.additionalAccounts) providers.push("claude", "codex");
    if (settings.openRouterEnabled) providers.push("openrouter");
    if (settings.deepSeekEnabled) providers.push("deepseek");
    const active = new Set<string>();
    const groups = await Promise.all(providers.map(async (provider): Promise<AccountReading[]> => {
      if (onlyPinned && !onlyPinned.startsWith(provider + ":")) return [];
      const name = names[provider];
      const primary = loginBinding(provider, snapshots.find(s => s.provider === provider)?.identity);
      const known = new Set(primary ? [primary] : []);
      let jobs: Job[];
      try {
        if (provider === "openrouter" || provider === "deepseek") {
          const key = process.env[provider === "openrouter" ? "OPENROUTER_API_KEY" : "DEEPSEEK_API_KEY"]?.trim() ?? "";
          const digest = cacheKey(provider, key);
          jobs = [{ provider, key: digest, binding: key ? digest : undefined, run: signal => balance(provider, key, signal) }];
        } else {
          jobs = await secondary(provider, settings, known);
        }
      } catch {
        return [{ provider, label: name, status: "unavailable", metrics: [] }];
      }
      if (this.stop.signal.aborted) return [];
      const entries = await Promise.all(jobs.map(job => {
        active.add(job.key);
        const knownBinding = job.binding ?? this.cache.get(job.key)?.binding;
        if (onlyPinned && knownBinding && knownBinding !== onlyPinned) return undefined;
        return this.readOne(job, settings, refresh);
      }));
      const rows: AccountReading[] = [];
      for (const entry of entries) {
        if (!entry?.value) continue;
        const { status, metrics, identity } = entry.value;
        const id = loginBinding(provider, identity);
        if (id && known.has(id)) continue;
        if (id) known.add(id);
        const account = settings.anonymizeAccounts === false && identity?.email || `Account ${rows.length + 2}`;
        const label = provider === "claude" || provider === "codex" ? `${name} · ${account}` : name;
        if (onlyPinned && entry.binding !== onlyPinned) continue;
        rows.push(bindAccount({ provider, label, status, metrics, id: entry.id, measuredAt: entry.measuredAt,
          retryAt: entry.retryAt }, entry.binding));
      }
      return rows;
    }));
    if (this.stop.signal.aborted) return [];
    if (generation === this.generation) {
      // A background check enumerates only the pinned provider. Retire
      // removed logins in that provider without flushing other accounts.
      const prefix = onlyPinned ? onlyPinned.split(":", 1)[0] + ":" : "";
      for (const [key, entry] of this.cache) {
        if (!key.startsWith(prefix) || active.has(key)) continue;
        if (entry.retryAt && entry.retryAt > Date.now()) {
          // A temporarily removed key must not bypass a provider cooldown.
          this.cache.set(key, { id: randomUUID(), binding: entry.binding, retryAt: entry.retryAt,
            nextPollAt: entry.retryAt, value: { status: "limited", metrics: [] } });
        } else this.cache.delete(key);
      }
    }
    return groups.flat();
  }
}

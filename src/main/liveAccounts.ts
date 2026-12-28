import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getAppConfigDir } from "../config/paths";
import type { Settings } from "../config/settings";
import { updateAppDataFile } from "../portable/appDataLock";
import { bindingFor, loginBinding, quotaMetrics, type AccountReading, type LinkedAccounts, type LiveAccount } from "../providers/linkedAccounts";
import type { UsageSnapshot } from "../providers/types";
import { validAlias, validIpcArguments, type AccountEdit } from "../shared/ipcContract";

interface Preferences {
  pin?: string;
  aliases: Record<string, string>;
}
export interface TrayAccount {
  label: string;
  source: "Primary CLI" | "Additional CLI" | "API key" | "Login not found";
  metrics: string[];
  status: "" | "Stale" | "Unavailable" | "Rate limited" | "Sign in again";
  measuredAt?: number;
  retryAt?: number;
}

const names = { claude: "Claude", codex: "Codex", deepseek: "DeepSeek", openrouter: "OpenRouter" };
const isKey = (key: unknown): key is string => typeof key === "string" && /^(claude|codex|openrouter|deepseek):[0-9a-f]{64}$/.test(key);
function parse(raw: string | null): Preferences {
  if (raw === null) return { aliases: {} };
  const doc = JSON.parse(raw);
  if (!doc?.aliases || typeof doc.aliases !== "object" || Array.isArray(doc.aliases)
      || (doc.pin !== undefined && !isKey(doc.pin))
      || !Object.entries(doc.aliases).every(([key, alias]) => isKey(key) && validAlias(alias))) {
    throw new Error("Cannot read live account preferences");
  }
  return { pin: doc.pin, aliases: doc.aliases };
}
function keyFor(snapshot: UsageSnapshot) {
  if (snapshot.status === "ok" || snapshot.status === "stale") return loginBinding(snapshot.provider, snapshot.identity);
}
function enabled(key: string, settings: Settings): boolean {
  if (key.startsWith("openrouter:")) return settings.openRouterEnabled;
  if (key.startsWith("deepseek:")) return settings.deepSeekEnabled;
  return settings.additionalAccounts;
}

/** Presentation metadata has its own local store. It never changes authentication,
 * snapshot ownership, the analytics cache, or any historical row. */
export class LiveAccounts {
  private prefs: Preferences = { aliases: {} };
  private settings?: Settings;
  private handles = new Map<string, string>();
  private snapshots: UsageSnapshot[] = [];
  private rows: AccountReading[] = [];
  private revision = 0;
  private reads = 0;
  private pendingRead?: { scope: string; response: Promise<AccountReading[]> };
  private manual = new Map<string, AccountReading>();
  private pinValue: TrayAccount | null = null;

  constructor(
    private readonly read: LinkedAccounts["read"],
    private readonly notify: (pin: TrayAccount | null) => void,
    private readonly file = path.join(getAppConfigDir(), "live-accounts.json"),
  ) {}

  async start(settings: Settings) {
    this.settings = settings;
    try {
      this.prefs = parse(await fs.readFile(this.file, "utf8"));
    } catch { /* Missing or damaged files do not affect live usage. Edits recheck under lock. */ }
    if (this.prefs.pin) this.publish();
  }

  get pin() { return this.pinValue; }
  get showNames() { return this.settings?.anonymizeAccounts === false; }

  async configure(settings: Settings) {
    this.settings = settings;
    // Hide private labels and retire handles before waiting for a network request.
    this.resetAdditional();
    await this.update(this.snapshots);
  }

  private resetAdditional() {
    this.reads++;
    this.pendingRead = undefined;
    this.manual.clear();
    this.rows = [];
    this.publish();
  }

  private alias(key: string) {
    return this.showNames ? this.prefs.aliases[key] : undefined;
  }

  private view(key?: string): LiveAccount | undefined {
    if (!key || !this.active(key)) return;
    let handle = this.handles.get(key);
    if (!handle) {
      handle = randomUUID();
      this.handles.set(key, handle);
    }
    const alias = this.alias(key);
    return { handle, ...(alias && { alias }), pinned: key === this.prefs.pin };
  }

  primary(snapshot: UsageSnapshot) {
    return this.view(keyFor(snapshot));
  }

  private active(key: string) {
    return this.snapshots.some(s => keyFor(s) === key)
      || this.rows.some(r => bindingFor(r) === key && r.status !== "expired" && r.status !== "missing"
        && (r.status === "ok" || r.measuredAt !== undefined));
  }

  private describe(key: string, row?: AccountReading): TrayAccount {
    const provider = key.split(":")[0] as keyof typeof names;
    const alias = this.alias(key);
    const label = [names[provider], alias].filter(Boolean).join(" · ");
    const snap = this.snapshots.find(s => keyFor(s) === key);
    if (snap) {
      return {
        label, source: "Primary CLI", metrics: quotaMetrics(snap),
        status: snap.status === "stale" ? "Stale" : "",
        measuredAt: Date.parse(snap.status === "ok" ? snap.updatedAt : snap.measuredAt ?? "") || undefined,
        retryAt: snap.retryAt,
      };
    }
    if (!row || bindingFor(row) !== key || !this.settings || !enabled(key, this.settings)) {
      return { label, source: "Login not found", status: "Unavailable", metrics: [] };
    }
    return {
      label, source: provider === "claude" || provider === "codex" ? "Additional CLI" : "API key",
      metrics: row.metrics, measuredAt: row.measuredAt, retryAt: row.retryAt,
      status: row.status === "ok" ? "" : row.status === "expired" ? "Sign in again" : row.status === "limited"
        ? "Rate limited" : row.measuredAt ? "Stale" : "Unavailable",
    };
  }

  private publish() {
    for (const key of this.handles.keys()) if (!this.active(key)) this.handles.delete(key);
    const pin = this.prefs.pin;
    this.pinValue = pin ? this.describe(pin, this.rows.find(r => bindingFor(r) === pin)) : null;
    this.notify(this.pinValue);
  }

  // This runs on the normal refresh loop even when the dashboard is closed.
  // Never run an extra job for a primary pin, an unpinned account or an opted-out provider.
  async update(snapshots: UsageSnapshot[]) {
    const ticket = ++this.revision;
    const previous = this.snapshots.map(keyFor).filter(Boolean);
    this.snapshots = snapshots;
    const current = snapshots.map(keyFor).filter(Boolean);
    if (previous.length !== current.length || previous.some(key => !current.includes(key))) this.resetAdditional();
    const pin = this.prefs.pin;
    if (!pin || !this.settings || !enabled(pin, this.settings) || snapshots.some(s => keyFor(s) === pin)) {
      this.publish();
      return;
    }
    const result = await this.read(this.settings, snapshots, undefined, pin).catch(() => []);
    if (ticket !== this.revision) return;
    const row = result.find(r => bindingFor(r) === pin);
    this.rows = this.rows.filter(r => bindingFor(r) !== pin);
    for (const [id, value] of this.manual) if (bindingFor(value) === pin) this.manual.delete(id);
    if (row) this.rows.push(row);
    this.publish();
  }

  additional(settings: Settings, refresh?: string): Promise<AccountReading[]> {
    if (refresh) return this.readAdditional(settings, refresh);
    // Simultaneous dashboard reads share a result. Only a change of login,
    // roots or account settings should invalidate an outstanding response.
    const scope = JSON.stringify([settings.anonymizeAccounts, settings.additionalAccounts,
      settings.openRouterEnabled, settings.deepSeekEnabled, settings.claudeRoots, settings.codexHomes,
      settings.providerTimeoutMs]);
    if (this.pendingRead?.scope === scope) return this.pendingRead.response;
    const response = this.readAdditional(settings).finally(() => {
      if (this.pendingRead?.response === response) this.pendingRead = undefined;
    });
    this.pendingRead = { scope, response };
    return response;
  }

  private async readAdditional(settings: Settings, refresh?: string) {
    // Each manual reply may carry stale copies of the other accounts. Keep
    // the requested rows until the next complete read or a change of login.
    if (!refresh) {
      this.reads++;
      this.manual.clear();
    }
    const generation = this.reads;
    const received = await this.read(settings, this.snapshots, refresh);
    if (generation !== this.reads) return [];
    if (refresh) {
      const row = received.find(value => value.id === refresh);
      if (row) this.manual.set(refresh, row);
      else this.manual.delete(refresh);
    }
    this.rows = received.map(row => row.id ? this.manual.get(row.id) ?? row : row);
    this.revision++;
    this.publish();
    return this.rows.map(row => {
      const liveAccount = this.view(bindingFor(row));
      return liveAccount ? { ...row, liveAccount } : row;
    });
  }

  async edit(edit: AccountEdit): Promise<boolean> {
    if (!validIpcArguments("accounts:edit", [edit])) return false;
    const key = "handle" in edit ? [...this.handles].find(([, handle]) => handle === edit.handle)?.[0] : undefined;
    try {
      let next!: Preferences;
      await updateAppDataFile(this.file, raw => {
        next = parse(raw);
        if ("clearPin" in edit) {
          delete next.pin;
        } else {
          if (!key || !this.active(key) || this.handles.get(key) !== edit.handle) throw new Error("Account unavailable");
          if (edit.alias !== undefined) {
            if (this.settings?.anonymizeAccounts !== false) throw new Error("Aliases hidden");
            const alias = edit.alias.trim();
            if (alias) next.aliases[key] = alias;
            else delete next.aliases[key];
          }
          if (edit.pinned) next.pin = key;
          else if (next.pin === key) delete next.pin;
        }
        return JSON.stringify(next) + "\n";
      });
      this.prefs = next;
      this.revision++;
      this.publish();
      return true;
    } catch {
      return false;
    }
  }
}

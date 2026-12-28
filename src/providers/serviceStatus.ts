import { httpFetch, requestSignal } from "../main/httpClient";

export const SERVICE_PAGES = {
  claude: "https://status.claude.com/",
  codex: "https://status.openai.com/",
} as const;

type Provider = keyof typeof SERVICE_PAGES;
export interface ServiceReading {
  provider: Provider;
  state: "operational" | "maintenance" | "incident" | "other" | "unknown";
  checkedAt: number;
  component?: string;
  title?: string;
  reportedAt?: number;
}

const ttl = 5 * 60_000;
const maxBytes = 1024 * 1024;
type Entry = Record<string, unknown>;
function record(input: unknown): Entry {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Entry : {};
}
function entries(input: unknown): Entry[] {
  return Array.isArray(input) ? input.slice(0, 250).map(record) : [];
}
function text(input: unknown) {
  return typeof input === "string" ? input.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 120) : "";
}

export function parseStatus(provider: Provider, response: unknown, checkedAt: number): ServiceReading {
  const reading = { provider, checkedAt };
  const raw = record(response);
  const indicator = record(raw.status).indicator;
  const components = entries(raw.components);
  const relevant = provider === "claude" ? /\bClaude (?:Code|API)\b|^api\.anthropic\.com$/i : /\bCodex\b|^(?:CLI|VS Code extension)$/i;
  const active = entries(raw.incidents).filter(i => !["resolved", "completed", "postmortem"].includes(text(i.status)));
  const affected = components.filter(c => relevant.test(text(c.name)));
  const outage = affected.find(c => ["degraded_performance", "partial_outage", "major_outage"].includes(text(c.status)));
  for (const incident of active) {
    const names = entries(incident.components).map(c => text(c.name)
      || (c.id ? text(components.find(row => row.id === c.id)?.name) : ""));
    const title = text(incident.name);
    const component = names.find(name => relevant.test(name));
    if (!component && !relevant.test(title)) continue;
    const updated = Date.parse(text(incident.updated_at ?? incident.created_at));
    return {
      ...reading, state: "incident", ...(title ? { title } : {}), ...(component ? { component } : {}),
      ...(Number.isFinite(updated) ? { reportedAt: updated } : {}),
    };
  }
  if (outage) return { ...reading, state: "incident", component: text(outage.name) };
  const maintenance = affected.find(c => c.status === "under_maintenance");
  if (maintenance) return { ...reading, state: "maintenance", component: text(maintenance.name) };
  if (active.length || ["minor", "major", "critical", "maintenance"].includes(text(indicator))) {
    return { ...reading, state: "other" };
  }
  // An empty or changed component list cannot confirm the health of this service.
  const healthy = indicator === "none" && affected.length > 0 && affected.every(c => c.status === "operational");
  return { ...reading, state: healthy ? "operational" : "unknown" };
}

async function readJson(response: Response) {
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    throw new Error("Status unavailable");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("Status response too large");
    }
    chunks.push(value);
  }
  return record(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

/** An independent, opt-in public read. No session, account, quota or event data. */
export class PublicStatus {
  private cache?: { until: number; rows: ServiceReading[] };
  private pending?: { abort: AbortController; result: Promise<ServiceReading[]> };

  constructor(private readonly request = httpFetch, private readonly now = Date.now) {}

  async read(enabled: boolean): Promise<ServiceReading[]> {
    if (!enabled) {
      this.cache = undefined;
      this.pending?.abort.abort();
      this.pending = undefined;
      return [];
    }
    if (this.cache && this.now() < this.cache.until) return this.cache.rows;
    if (this.pending) return this.pending.result;
    const abort = new AbortController();
    const result = Promise.all([this.check("claude", abort.signal), this.check("codex", abort.signal)]).then(rows => {
      if (abort.signal.aborted) return [];
      this.cache = { until: Math.max(...rows.map(row => row.checkedAt)) + ttl, rows };
      return rows;
    }).finally(() => {
      if (this.pending?.abort === abort) this.pending = undefined;
    });
    this.pending = { abort, result };
    return result;
  }

  private async check(provider: Provider, parent: AbortSignal): Promise<ServiceReading> {
    const signal = requestSignal(7500, parent);
    const get = async (endpoint: string) => readJson(await this.request(SERVICE_PAGES[provider] + "api/v2/" + endpoint, {
      signal, credentials: "omit", redirect: "error", cache: "no-store",
    }));
    try {
      const summary = await get("summary.json");
      const initial = parseStatus(provider, summary, this.now());
      if (!Array.isArray(summary.incidents) && (initial.state === "incident" || initial.state === "other")) {
        // Some summaries only publish component states. An optional details failure
        // must not hide a confirmed outage or override the summary.
        const details = await get("incidents/unresolved.json").catch(() => undefined);
        if (details) return parseStatus(provider, { ...summary, incidents: details.incidents }, this.now());
      }
      return initial;
    } catch {
      return { provider, state: "unknown", checkedAt: this.now() };
    }
  }
}

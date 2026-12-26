import { createInterface } from "node:readline";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { FileParseCache } from "./file-parse-cache";
import { basenameAnySeparator } from "../shared/projectName";
import { usageTimestamp } from "../shared/usageTimestamp";

export type CodexTier = "standard" | "fast" | "flex";

export function parseCodexTier(value: unknown): CodexTier | undefined {
  switch (typeof value === "string" ? value.trim().toLowerCase() : undefined) {
    case "fast":
    case "priority": return "fast";
    case "flex": return "flex";
    case "default":
    case "standard": return "standard";
    default: return undefined;
  }
}

export interface CodexTokenEvent {
  timestamp: string;
  model: string;
  isFallback: boolean;
  session: string;
  directory: string;
  projectName?: string;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens?: number;
  speed?: CodexTier;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  costUSD?: number;
  inputCostUSD?: number;
  outputCostUSD?: number;
  cacheCreationCostUSD?: number;
  cacheReadCostUSD?: number;
  pricingVersion?: string;
  sourceEventId?: string;
  /** A matched compaction can be copied into a different rollout. */
  compactionResponseId?: string;
  /** Original encounter ordinal when replay filtering removed earlier events. */
  sourceOrdinal?: number;
}

type TokenTotals = {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  total_tokens: number;
};

const codexFileCache = new FileParseCache<CodexTokenEvent[]>();

export interface CodexSourceFileRef {
  file: string;     // absoluter Pfad zur .jsonl-Datei
  baseDir: string;  // sessionsDir, aus dem die Datei stammt
}

/** Archiving flattens the date folders but preserves the rollout filename. */
export function preferActiveCodexSessions(refs: CodexSourceFileRef[]): CodexSourceFileRef[] {
  const archived = (ref: CodexSourceFileRef) => path.basename(ref.baseDir) === "archived_sessions";
  if (!refs.some(archived)) return refs;
  const key = (ref: CodexSourceFileRef) => path.resolve(ref.baseDir, "..", path.basename(ref.file));
  const active = new Set(refs.filter(ref => path.basename(ref.baseDir) === "sessions").map(key));
  return refs.filter(ref => !archived(ref) || !active.has(key(ref)));
}

/** Lists every Codex session .jsonl source file across the given session dirs. */
export async function listCodexSourceFiles(sessionsDir: string | string[]): Promise<CodexSourceFileRef[]> {
  const dirs = Array.isArray(sessionsDir) ? sessionsDir : [sessionsDir];
  const refs: CodexSourceFileRef[] = [];
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = (await fs.readdir(dir, { recursive: true })) as string[];
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.endsWith(".jsonl")) refs.push({ file: path.join(dir, e), baseDir: dir });
    }
  }
  return preferActiveCodexSessions(refs);
}

export interface StrictCodexReaderDependencies {
  createReadStream?: (filePath: string, options: { encoding: BufferEncoding }) => NodeJS.ReadableStream;
  /** Optional evidence for the read-only historical duplicate preview. */
  onRepeatedUsage?: (repeat: CodexTokenEvent, previous: CodexTokenEvent) => void;
}

/** Strict ingestion listing: configured directory I/O errors propagate. */
export async function listCodexSourceFilesStrict(sessionsDir: string | string[]): Promise<CodexSourceFileRef[]> {
  const dirs = Array.isArray(sessionsDir) ? sessionsDir : [sessionsDir];
  const refs: CodexSourceFileRef[] = [];
  for (const dir of dirs) {
    const entries = (await fs.readdir(dir, { recursive: true })) as string[];
    for (const entry of entries) {
      if (entry.endsWith(".jsonl")) refs.push({ file: path.join(dir, entry), baseDir: dir });
    }
  }
  return preferActiveCodexSessions(refs);
}

/** Filter parsed events so earlier records still establish cumulative usage deltas. */
export async function readCodexTokensFromFiles(refs: CodexSourceFileRef[], billingStart?: Date, billingEnd?: Date): Promise<CodexTokenEvent[]> {
  return readCodexEvents(refs, billingStart, billingEnd, false);
}

/** Strict ingestion reader: outer stream errors propagate and failed parses are not cached. */
export async function readCodexTokensFromFilesStrict(
  refs: CodexSourceFileRef[],
  billingStart?: Date,
  dependencies: StrictCodexReaderDependencies = {},
): Promise<CodexTokenEvent[]> {
  return readCodexEvents(refs, billingStart, undefined, true, dependencies);
}

async function readCodexEvents(
  refs: CodexSourceFileRef[],
  billingStart: Date | undefined,
  billingEnd: Date | undefined,
  strict: boolean,
  dependencies: StrictCodexReaderDependencies = {},
): Promise<CodexTokenEvent[]> {
  const events: CodexTokenEvent[] = [];
  const compactions = new Set<string>();
  const cached = strict ? undefined : codexFileCache.startScan(refs);
  for (const ref of refs) {
    const parsed = cached
      ? await cached(ref.file, () => parseCodexJsonlFile(ref.file, ref.baseDir))
      : await parseCodexJsonlFile(ref.file, ref.baseDir, true, dependencies);
    for (const event of parsed) {
      if (event.compactionResponseId) {
        if (compactions.has(event.compactionResponseId)) continue;
        compactions.add(event.compactionResponseId);
      }
      if (billingStart || billingEnd) {
        const ms = Date.parse(event.timestamp);
        if (!Number.isFinite(ms) || (billingStart && ms < billingStart.getTime()) || (billingEnd && ms > billingEnd.getTime())) continue;
      }
      events.push(event);
    }
  }
  return events;
}

export async function readCodexTokensForPeriod(
  sessionsDir: string | string[],
  billingStart: Date,
  billingEnd?: Date,
): Promise<CodexTokenEvent[]> {
  const refs = await listCodexSourceFiles(sessionsDir);
  return readCodexTokensFromFiles(refs, billingStart, billingEnd);
}

async function parseCodexJsonlFile(
  filePath: string,
  sessionsDir: string,
  strict = false,
  dependencies: StrictCodexReaderDependencies = {},
): Promise<CodexTokenEvent[]> {
  const events: CodexTokenEvent[] = [];
  let currentModel: string | null = null;
  let currentProjectName: string | null = null;
  let previousTotals = zeroTotals();
  let speed: CodexTokenEvent["speed"];
  const fork = new ForkBoundary();
  const compactions = new CompactionTracker();
  const session = path.basename(filePath, ".jsonl");
  const directory = path.relative(sessionsDir, path.dirname(filePath)) || ".";

  function makeEvent(entry: Record<string, unknown>, info: Record<string, unknown>, delta: TokenTotals): CodexTokenEvent | undefined {
    const timestamp = typeof entry.timestamp === "string" ? entry.timestamp
      : typeof entry.timestamp === "number" && Number.isSafeInteger(entry.timestamp)
        && entry.timestamp >= 1e12 && entry.timestamp < 1e13
        ? new Date(entry.timestamp).toISOString() : null;
    if (!timestamp || !usageTimestamp(timestamp)) return;
    const model = resolveModel(info, currentModel);
    const read = Math.min(delta.cached_input_tokens, delta.input_tokens);
    const write = Math.min(delta.cache_write_input_tokens, delta.input_tokens - read);
    return {
      timestamp, model, isFallback: model === "gpt-5", session, directory,
      ...(currentProjectName ? { projectName: currentProjectName } : {}),
      inputTokens: delta.input_tokens,
      cachedInputTokens: read,
      ...(write ? { cacheCreationTokens: write } : {}),
      ...(speed ? { speed } : {}),
      outputTokens: delta.output_tokens,
      reasoningOutputTokens: delta.reasoning_output_tokens,
      totalTokens: delta.total_tokens,
      ...(typeof entry.id === "string" && entry.id ? { sourceEventId: entry.id } : {}),
    };
  }

  try {
    const rl = createInterface({
      input: (dependencies.createReadStream ?? createReadStream)(filePath, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry: Record<string, unknown>;
      try {
        const parsed = asRecord(JSON.parse(trimmed));
        if (!parsed) continue;
        entry = parsed;
      } catch {
        continue;
      }

      if (entry.type === "session_meta" || entry.type === "turn_context") {
        const payload = asRecord(entry.payload);
        if (entry.type === "session_meta" && payload) fork.session(payload);
        const model = payload?.model;
        if (typeof model === "string" && model) currentModel = model;
        if (payload && Object.prototype.hasOwnProperty.call(payload, "cwd")) {
          currentProjectName = basenameAnySeparator(payload.cwd) ?? null;
        }
        continue;
      }

      const payload = asRecord(entry.payload);
      if (entry.type === "compacted") {
        const id = identifier(payload?.compaction_response_id);
        const event = id && compactions.mark(id);
        if (event) events.push(event);
        continue;
      }
      if (entry.type === "token_usage_record") {
        fork.marker(payload?.thread_id, events.length, true);
        const id = identifier(payload?.response_id);
        const usage = asRecord(payload?.usage);
        if (!payload || !id || !usage) continue;
        const delta = extractTotals(usage);
        if (!delta.input_tokens && !delta.output_tokens) continue;
        const event = makeEvent(entry, payload, delta);
        if (!event) continue;
        event.isFallback = !identifier(payload.model) && !identifier(asRecord(payload.metadata)?.model);
        event.compactionResponseId = id;
        const thread = asRecord(payload.thread_token_usage);
        if (compactions.record(id, event, delta, thread && extractTotals(thread))) events.push(event);
        continue;
      }
      if (entry.type !== "event_msg") continue;
      if (payload?.type === "thread_settings_applied") {
        fork.marker(payload.thread_id, events.length, false);
        const settings = asRecord(payload.thread_settings);
        if (settings && Object.hasOwn(settings, "service_tier")) {
          speed = parseCodexTier(settings.service_tier);
        }
        continue;
      }
      if (!payload || payload.type !== "token_count" || payload.info == null) continue;
      const info = asRecord(payload.info);
      if (!info) continue;

      const lastUsage = asRecord(info.last_token_usage);
      const totalUsage = asRecord(info.total_token_usage);

      const oldTotals = previousTotals;
      if (totalUsage) {
        const totals = extractTotals(totalUsage);
        // Codex re-emits token_count with an unchanged cumulative total, for
        // example after a context compaction or a turn_context update. Its
        // last_token_usage then repeats the previous call, which was already
        // counted, so the event carries no new usage.
        if (sameTotals(totals, oldTotals)) {
          if (dependencies.onRepeatedUsage && lastUsage && events.length) {
            const repeat = makeEvent(entry, info, extractTotals(lastUsage));
            if (repeat) dependencies.onRepeatedUsage(repeat, events[events.length - 1]);
          }
          continue;
        }
        previousTotals = totals;
      } else if (lastUsage) {
        const d = extractTotals(lastUsage);
        previousTotals = {
          input_tokens: previousTotals.input_tokens + d.input_tokens,
          cached_input_tokens: previousTotals.cached_input_tokens + d.cached_input_tokens,
          cache_write_input_tokens: previousTotals.cache_write_input_tokens + d.cache_write_input_tokens,
          output_tokens: previousTotals.output_tokens + d.output_tokens,
          reasoning_output_tokens: previousTotals.reasoning_output_tokens + d.reasoning_output_tokens,
          total_tokens: previousTotals.total_tokens + d.total_tokens,
        };
      }

      let delta: TokenTotals;
      if (lastUsage) {
        delta = extractTotals(lastUsage);
      } else if (totalUsage) {
        delta = diffTotals(previousTotals, oldTotals);
      } else {
        continue;
      }

      const event = makeEvent(entry, info, delta);
      if (!event) continue;
      compactions.snapshot(delta, totalUsage && previousTotals);
      events.push(event);
    }
  } catch (error) {
    if (strict) throw error;
    // file not found or read error — return what was collected so far
  }

  return fork.ownUsage(events);
}

function identifier(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

// Most usage records are normal calls. Only an explicit matching marker
// authorizes an extra charge, and a local snapshot can already cover it.
class CompactionTracker {
  private readonly markers = new Set<string>();
  private readonly settled = new Set<string>();
  private readonly pending = new Map<string, { event: CodexTokenEvent; delta: TokenTotals; thread: TokenTotals | null }>();
  private latest?: string;

  mark(id: string): CodexTokenEvent | undefined {
    if (this.settled.has(id)) return;
    const pending = this.pending.get(id);
    if (!pending) {
      this.markers.add(id);
      return;
    }
    this.pending.delete(id);
    this.settled.add(id);
    return pending.event;
  }

  record(id: string, event: CodexTokenEvent, delta: TokenTotals, thread: TokenTotals | null): boolean {
    this.latest = id;
    if (this.settled.has(id) || this.pending.has(id)) return false;
    if (this.markers.delete(id)) {
      this.settled.add(id);
      return true;
    }
    this.pending.set(id, { event, delta, thread });
    return false;
  }

  snapshot(delta: TokenTotals, total: TokenTotals | null): void {
    const id = this.latest;
    if (!id) return;
    const record = this.pending.get(id);
    if (record && (sameTotals(record.delta, delta) || (record.thread && total && sameTotals(record.thread, total)))) {
      this.pending.delete(id);
      this.settled.add(id);
    }
  }
}

/** Only discard a proven replay interval. A missing parent or an old log may
 * have no reliable boundary. Timestamps alone cannot establish ownership. */
class ForkBoundary {
  private child?: string;
  private spawned = false;
  private start?: number;
  private end?: number;
  private initialized = false;

  session(payload: Record<string, unknown>): void {
    if (this.initialized) return;
    this.initialized = true;
    const child = identifier(payload.id);
    const agent = asRecord(asRecord(payload.source)?.subagent);
    const spawnParent = identifier(asRecord(agent?.thread_spawn)?.parent_thread_id);
    const parent = identifier(payload.forked_from_id) ?? spawnParent;
    if (!child || !parent || child === parent) return;
    this.child = child;
    this.spawned = !!spawnParent;
  }

  marker(value: unknown, index: number, record: boolean): void {
    if (!this.child || this.end !== undefined) return;
    const thread = identifier(value);
    if (thread === this.child || (this.spawned && record && !thread)) {
      this.end = index;
    } else if (thread && !(this.spawned && record)) {
      this.start ??= index;
    }
  }

  ownUsage(events: CodexTokenEvent[]): CodexTokenEvent[] {
    const { start, end } = this;
    if (start === undefined || end === undefined || start >= end) return events;
    // Keep the original identity of each surviving same-instant request. This
    // prevents a new import from overwriting an older, unrelated stored event.
    const ordinals = new Map<string, number>();
    for (const [index, event] of events.entries()) {
      if (event.sourceEventId || event.compactionResponseId) continue;
      const key = JSON.stringify([Date.parse(event.timestamp), event.model]);
      const ordinal = ordinals.get(key) ?? 0;
      ordinals.set(key, ordinal + 1);
      if (index >= end) event.sourceOrdinal = ordinal;
    }
    return events.slice(0, start).concat(events.slice(end));
  }
}

function resolveModel(info: Record<string, unknown>, currentModel: string | null): string {
  if (typeof info.model === "string" && info.model) return info.model;
  const meta = asRecord(info.metadata);
  if (meta && typeof meta.model === "string" && meta.model) return meta.model;
  return currentModel ?? "gpt-5";
}

function extractTotals(obj: Record<string, unknown>): TokenTotals {
  const input = positiveNumber(obj.input_tokens ?? obj.prompt_tokens ?? obj.input);
  const output = positiveNumber(obj.output_tokens ?? obj.completion_tokens ?? obj.output);
  return {
    input_tokens: input,
    cached_input_tokens: positiveNumber(obj.cached_input_tokens ?? obj.cache_read_input_tokens ?? obj.cached_tokens),
    cache_write_input_tokens: positiveNumber(obj.cache_write_input_tokens ?? obj.cache_creation_input_tokens),
    output_tokens: output,
    reasoning_output_tokens: positiveNumber(obj.reasoning_output_tokens ?? obj.reasoning_tokens),
    total_tokens: positiveNumber(obj.total_tokens) || input + output,
  };
}

function diffTotals(current: TokenTotals, prev: TokenTotals): TokenTotals {
  return {
    input_tokens: Math.max(current.input_tokens - prev.input_tokens, 0),
    cached_input_tokens: Math.max(current.cached_input_tokens - prev.cached_input_tokens, 0),
    cache_write_input_tokens: Math.max(current.cache_write_input_tokens - prev.cache_write_input_tokens, 0),
    output_tokens: Math.max(current.output_tokens - prev.output_tokens, 0),
    reasoning_output_tokens: Math.max(current.reasoning_output_tokens - prev.reasoning_output_tokens, 0),
    total_tokens: Math.max(current.total_tokens - prev.total_tokens, 0),
  };
}

function sameTotals(left: TokenTotals, right: TokenTotals): boolean {
  return left.input_tokens === right.input_tokens
    && left.cached_input_tokens === right.cached_input_tokens
    && left.cache_write_input_tokens === right.cache_write_input_tokens
    && left.output_tokens === right.output_tokens
    && left.reasoning_output_tokens === right.reasoning_output_tokens
    && left.total_tokens === right.total_tokens;
}

function zeroTotals(): TokenTotals {
  return { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 };
}

function positiveNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

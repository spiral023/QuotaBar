import type { PriceEvidence } from "./priceEvidence";
import { transcriptRecords, type TranscriptIssue } from "./transcript-lines";
import { createReadStream } from "node:fs";
import { transcriptFiles } from "./transcript-files";
import path from "node:path";
import { FileParseCache } from "./file-parse-cache";
import { basenameAnySeparator } from "../shared/projectName";
import { projectIdFromCwd } from "../shared/projectIdentity";
import { usageTimestamp } from "../shared/usageTimestamp";

import { codexProfiles, parseCodexTier, type CodexTier, type CodexTierSetting } from "./codex-profile";
import { ownedUsage, rememberCall, type Rollout, type ReplayEvidence } from "./codex-replay";
import { compressedRollout } from "./zstd-rollout";
export { parseCodexTier, type CodexTier } from "./codex-profile";

export interface CodexTokenEvent extends PriceEvidence {
  timestamp: string;
  model: string;
  isFallback: boolean;
  session: string;
  directory: string;
  projectName?: string;
  projectId?: string;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens?: number;
  speed?: CodexTier;
  tierSource?: CodexTierSetting["tierSource"];
  headless?: true;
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

interface ParsedRollout extends Rollout {
  diagnostics?: () => void;
}

const codexFileCache = new FileParseCache<ParsedRollout>(128, 100_000, value => value.events.length);

export interface CodexSourceFileRef {
  file: string;
  baseDir: string;
}

/** Archiving flattens the date folders but preserves the rollout filename. */
export function preferActiveCodexSessions(refs: CodexSourceFileRef[]): CodexSourceFileRef[] {
  const winners = new Map<string, CodexSourceFileRef>();
  for (const ref of refs) {
    const key = path.resolve(ref.file).replace(/\.zst$/, "");
    const old = winners.get(key);
    if (!old || !ref.file.endsWith(".zst")) winners.set(key, ref);
  }
  const distinct = [...winners.values()];
  const key = (ref: CodexSourceFileRef) => path.resolve(ref.baseDir, "..", path.basename(ref.file)).replace(/\.zst$/, "");
  const active = new Set(distinct.filter(ref => path.basename(ref.baseDir) === "sessions").map(key));
  return distinct.filter(ref => path.basename(ref.baseDir) !== "archived_sessions" || !active.has(key(ref)));
}

/** Lists every Codex session .jsonl source file across the given session dirs. */
export async function listCodexSourceFiles(sessionsDir: string | string[]): Promise<CodexSourceFileRef[]> {
  const dirs = Array.isArray(sessionsDir) ? sessionsDir : [sessionsDir];
  const refs: CodexSourceFileRef[] = [];
  for (const dir of dirs) {
    try {
      for (const ref of await transcriptFiles(dir, true)) refs.push(ref);
    } catch { continue; }
  }
  return preferActiveCodexSessions(refs);
}

export interface StrictCodexReaderDependencies extends ReplayEvidence {
  onIssue?: (kind: TranscriptIssue) => void;
  onRollout?: (ref: CodexSourceFileRef, thread?: string, parent?: string) => void;
  onHeadless?: (event: CodexTokenEvent) => void;
  createReadStream?: (filePath: string, options: { encoding: BufferEncoding }) => NodeJS.ReadableStream;
  /** Optional evidence for the read-only historical duplicate preview. */
  onRepeatedUsage?: (repeat: CodexTokenEvent, previous: CodexTokenEvent) => void;
}

/** Strict ingestion listing: configured directory I/O errors propagate. */
export async function listCodexSourceFilesStrict(sessionsDir: string | string[]): Promise<CodexSourceFileRef[]> {
  const dirs = Array.isArray(sessionsDir) ? sessionsDir : [sessionsDir];
  const refs: CodexSourceFileRef[] = [];
  for (const dir of dirs) {
    for (const ref of await transcriptFiles(dir, true)) refs.push(ref);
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
  const reader = createCodexScan(refs, dependencies, strict);
  for (const ref of refs) {
    const parsed = await reader(ref);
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

function sourceHome(ref: CodexSourceFileRef): string {
  return ["sessions", "archived_sessions"].includes(path.basename(ref.baseDir))
    ? path.resolve(ref.baseDir, "..") : path.resolve(ref.baseDir);
}

export function rolloutFileId(ref: CodexSourceFileRef): string {
  return path.basename(ref.file.replace(/\.zst$/, ""), ".jsonl")
    .replace(/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-/, "");
}

/** A linked parent may be in the archive or unchanged since an earlier scan.
 * Locate it only in the known inputs for this home, then verify its metadata. */
export function createCodexScan(
  refs: CodexSourceFileRef[], dependencies: StrictCodexReaderDependencies = {}, strict = true,
) {
  const cached = strict ? undefined : codexFileCache.startScan(refs);
  const profile = codexProfiles();
  const byId = new Map<string, CodexSourceFileRef | null>();
  const byName = new Map<string, CodexSourceFileRef[]>();
  const key = (ref: CodexSourceFileRef, id: string) => JSON.stringify([sourceHome(ref), id]);
  const recent = new Map<string, ParsedRollout>();
  const failures = new Set<string>();
  for (const ref of refs) {
    const id = key(ref, rolloutFileId(ref));
    byId.set(id, byId.has(id) ? null : ref);
    if (!/^rollout-\d{4}-\d{2}-\d{2}T/.test(path.basename(ref.file))) {
      const home = sourceHome(ref);
      if (!byName.has(home)) byName.set(home, []);
      byName.get(home)!.push(ref);
    }
  }
  async function load(ref: CodexSourceFileRef): Promise<ParsedRollout> {
    const hit = recent.get(ref.file);
    if (hit) return hit;
    const parse = async () => {
      // A linked parent can be read ahead of its own turn. Publish diagnostics
      // only with the full, verified file, once per source.
      if (!dependencies.onIssue && !dependencies.onRepeatedUsage && !dependencies.onHeadless) {
        return parseCodexJsonlFile(ref.file, ref.baseDir, strict, dependencies);
      }
      const issues = new Map<TranscriptIssue, number>();
      const repeats: Array<[CodexTokenEvent, CodexTokenEvent]> = [];
      const result = await parseCodexJsonlFile(ref.file, ref.baseDir, strict, {
        createReadStream: dependencies.createReadStream,
        onIssue: kind => issues.set(kind, (issues.get(kind) ?? 0) + 1),
        onRepeatedUsage: dependencies.onRepeatedUsage && ((a, b) => repeats.push([a, b])),
      });
      return { ...result, diagnostics() {
        for (const [kind, count] of issues) for (let i = 0; i < count; i++) dependencies.onIssue?.(kind);
        for (const [a, b] of repeats) dependencies.onRepeatedUsage?.(a, b);
        if (dependencies.onHeadless) for (const event of result.events) if (event.headless) dependencies.onHeadless(event);
      } };
    };
    const parsed: ParsedRollout = cached ? await cached(ref.file, parse) : await parse();
    if (parsed.thread) {
      const id = key(ref, parsed.thread);
      const old = byId.get(id);
      byId.set(id, old === null || (old && old.file !== ref.file) ? null : ref);
    }
    if (recent.size >= 24) recent.delete(recent.keys().next().value!);
    recent.set(ref.file, parsed);
    return parsed;
  }
  async function findParent(ref: CodexSourceFileRef, parent: string): Promise<Rollout | undefined> {
    const id = key(ref, parent);
    const indexed = byId.get(id);
    const candidates = indexed === undefined ? byName.get(sourceHome(ref)) ?? [] : indexed ? [indexed] : [];
    let match: Rollout | undefined;
    for (const other of candidates) {
      if (ref.file === other.file || failures.has(other.file)) continue;
      try {
        const original = await load(other);
        if (original.thread !== parent) continue;
        if (match) return;
        match = original;
      } catch {
        // The parent receives its own retry. Missing evidence cannot erase a child.
        failures.add(other.file);
      }
    }
    return match;
  }
  return async (ref: CodexSourceFileRef): Promise<CodexTokenEvent[]> => {
    const parsed = await load(ref);
    parsed.diagnostics?.();
    dependencies.onRollout?.(ref, parsed.thread, parsed.parent);
    const linked = parsed.parent && parsed.end !== 0 && (parsed.start === undefined || parsed.end === undefined)
      ? await findParent(ref, parsed.parent) : undefined;
    const own = ownedUsage(parsed, linked, dependencies);
    const setting = await profile(ref.baseDir);
    return setting ? own.map(event => event.speed ? event : { ...event, ...setting }) : own;
  };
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
): Promise<Rollout> {
  const events: CodexTokenEvent[] = [];
  let currentModel: string | null = null;
  let currentProjectName: string | null = null;
  let projectId: string | undefined;
  let previousTotals = zeroTotals();
  let speed: CodexTokenEvent["speed"];
  const fork = new ForkBoundary();
  const headless = new HeadlessCalls(events);
  const compactions = new CompactionTracker();
  const session = path.basename(filePath.replace(/\.zst$/, ""), ".jsonl");
  const directory = path.relative(sessionsDir, path.dirname(filePath)) || ".";

  function makeEvent(entry: Record<string, unknown>, info: Record<string, unknown>, delta: TokenTotals): CodexTokenEvent | undefined {
    const timestamp = typeof entry.timestamp === "string" ? entry.timestamp
      : typeof entry.timestamp === "number" && Number.isSafeInteger(entry.timestamp)
        && entry.timestamp >= 1e12 && entry.timestamp < 1e13
        ? new Date(entry.timestamp).toISOString() : null;
    if (!timestamp || !usageTimestamp(timestamp)) return;
    // Model spelling contributes to historical event identity. Keep it byte-for-byte.
    const metadataModel = asRecord(info.metadata)?.model;
    const observed = typeof info.model === "string" && info.model ? info.model
      : typeof metadataModel === "string" && metadataModel ? metadataModel : undefined;
    const model = observed ?? currentModel ?? "gpt-5";
    const tier = parseCodexTier(info.service_tier ?? entry.service_tier) ?? speed;
    const read = Math.min(delta.cached_input_tokens, delta.input_tokens);
    const write = Math.min(delta.cache_write_input_tokens, delta.input_tokens - read);
    return {
      timestamp, model, isFallback: !observed && !currentModel, session, directory,
      modelOrigin: observed ? "reported" : currentModel ? "context" : "assumed",
      ...(currentProjectName ? { projectName: currentProjectName } : {}),
      ...(projectId ? { projectId } : {}),
      inputTokens: delta.input_tokens,
      cachedInputTokens: read,
      ...(write ? { cacheCreationTokens: write } : {}),
      ...(tier ? { speed: tier } : {}),
      outputTokens: delta.output_tokens,
      reasoningOutputTokens: delta.reasoning_output_tokens,
      totalTokens: delta.total_tokens,
      ...(typeof entry.id === "string" && entry.id ? { sourceEventId: entry.id } : {}),
    };
  }

  try {
    const input = filePath.endsWith(".zst") ? compressedRollout(filePath)
      : (dependencies.createReadStream ?? createReadStream)(filePath, { encoding: "utf8" });
    for await (const entry of transcriptRecords(input, dependencies.onIssue)) {
      if (entry.type === "session_meta" || entry.type === "turn_context") {
        const payload = asRecord(entry.payload);
        if (entry.type === "session_meta" && payload) fork.session(payload);
        if (payload && Object.hasOwn(payload, "service_tier")) speed = parseCodexTier(payload.service_tier);
        const model = payload?.model;
        if (typeof model === "string" && model) currentModel = model;
        if (payload && Object.prototype.hasOwnProperty.call(payload, "cwd")) {
          currentProjectName = basenameAnySeparator(payload.cwd) ?? null;
          projectId = projectIdFromCwd(payload.cwd);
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
        if (!payload || !id || !usage) { dependencies.onIssue?.("invalidUsage"); continue; }
        const delta = extractTotals(usage);
        if (!delta.input_tokens && !delta.output_tokens) continue;
        const event = makeEvent(entry, payload, delta);
        if (!event) { dependencies.onIssue?.("invalidUsage"); continue; }
        event.isFallback = !identifier(payload.model) && !identifier(asRecord(payload.metadata)?.model);
        event.compactionResponseId = id;
        const thread = asRecord(payload.thread_token_usage);
        if (compactions.record(id, event, delta, thread && extractTotals(thread))) events.push(event);
        continue;
      }
      if (entry.type !== "event_msg") {
        const envelope = resultEnvelope(entry);
        if (envelope) {
          const totals = extractTotals(envelope.usage);
          const event = makeEvent(envelope.entry, envelope.info, totals);
          if (!event || (!totals.input_tokens && !totals.output_tokens)) {
            dependencies.onIssue?.("invalidUsage");
          } else headless.add(event, envelope.response);
        } else if (asRecord(entry.usage) || asRecord(payload?.usage)) dependencies.onIssue?.("unsupportedUsage");
        continue;
      }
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
      if (!event) {
        dependencies.onIssue?.("invalidUsage");
        continue;
      }
      const response = identifier(info.response_id ?? payload.response_id ?? entry.response_id);
      rememberCall(event, response, totalUsage ? JSON.stringify(previousTotals) : undefined);
      compactions.snapshot(delta, totalUsage && previousTotals);
      if (!headless.snapshot(response)) events.push(event);
    }
  } catch (error) {
    if (strict) throw error;
    // Never accept the readable prefix of a broken archive.
    if (filePath.endsWith(".zst")) return { events: [] };
  }

  if (dependencies.onIssue) {
    for (let n = 0; n < compactions.unpaired; n++) dependencies.onIssue("unpairedRecord");
  }
  return { events, thread: fork.thread, parent: fork.parent, start: fork.start, end: fork.end };
}

function resultEnvelope(entry: Record<string, unknown>) {
  const type = entry.type;
  if (type !== undefined && type !== "result" && type !== "turn.completed" && type !== "response.completed") return;
  const nested = type === "response.completed" ? asRecord(entry.response) : undefined;
  const info = nested ?? entry;
  const usage = asRecord(info.usage);
  if (!usage) return;
  const response = identifier(info.response_id ?? info.id ?? entry.response_id);
  const timestamp = [entry.timestamp, info.timestamp, info.created_at, info.createdAt, entry.created_at]
    .map(value => typeof value === "number" && Number.isSafeInteger(value) && value >= 1e9 && value < 1e10
      ? value * 1000 : value)
    .find(value => typeof value === "string" ? usageTimestamp(value)
      : typeof value === "number" && Number.isSafeInteger(value) && value >= 1e12 && value < 1e13);
  const model = identifier(info.model) ?? identifier(info.model_name) ?? identifier(entry.model);
  return { entry: { ...entry, timestamp, id: response }, info: { ...info, model }, usage, response };
}

/** A response and its later cumulative snapshot can describe the very same
 * request. Require a shared response ID, never just a matching token count. */
class HeadlessCalls {
  private results = new Set<string>();
  private snapshots = new Set<string>();

  constructor(private readonly events: CodexTokenEvent[]) {}

  add(event: CodexTokenEvent, id?: string): boolean {
    event.headless = true;
    if (id) {
      if (this.snapshots.has(id) || this.results.has(id)) return false;
      this.results.add(id);
      rememberCall(event, id);
    }
    this.events.push(event);
    return true;
  }

  snapshot(id?: string): boolean {
    if (!id) return false;
    this.snapshots.add(id);
    return this.results.has(id);
  }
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

  get unpaired(): number { return this.pending.size; }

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
  thread?: string;
  parent?: string;
  private spawned = false;
  start?: number;
  end?: number;
  private initialized = false;

  session(payload: Record<string, unknown>): void {
    if (this.initialized) return;
    this.initialized = true;
    const child = identifier(payload.id);
    this.thread = child;
    const agent = asRecord(asRecord(payload.source)?.subagent);
    const spawnParent = identifier(asRecord(agent?.thread_spawn)?.parent_thread_id);
    const parent = identifier(payload.forked_from_id) ?? spawnParent;
    if (!child || !parent || child === parent) return;
    this.parent = parent;
    this.spawned = !!spawnParent;
  }

  marker(value: unknown, index: number, record: boolean): void {
    if (!this.parent || this.end !== undefined) return;
    const thread = identifier(value);
    if (thread === this.thread || (this.spawned && record && !thread)) {
      this.end = index;
    } else if (thread && !(this.spawned && record)) {
      this.start ??= index;
    }
  }

}

function extractTotals(obj: Record<string, unknown>): TokenTotals {
  const input = positiveNumber(obj.input_tokens ?? obj.prompt_tokens ?? obj.input);
  const output = positiveNumber(obj.output_tokens ?? obj.completion_tokens ?? obj.output);
  return {
    input_tokens: input,
    cached_input_tokens: positiveNumber(obj.cached_input_tokens ?? obj.cache_read_input_tokens ?? obj.cached_tokens
      ?? asRecord(obj.input_tokens_details)?.cached_tokens ?? asRecord(obj.prompt_tokens_details)?.cached_tokens),
    cache_write_input_tokens: positiveNumber(obj.cache_write_input_tokens ?? obj.cache_creation_input_tokens),
    output_tokens: output,
    reasoning_output_tokens: positiveNumber(obj.reasoning_output_tokens ?? obj.reasoning_tokens
      ?? asRecord(obj.output_tokens_details)?.reasoning_tokens),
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

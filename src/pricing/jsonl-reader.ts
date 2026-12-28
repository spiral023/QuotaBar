import type { PriceEvidence } from "./priceEvidence";
import { selectClaudeUsage, type ClaudeCandidate } from "./claude-selection";
import { usageTimestamp } from "../shared/usageTimestamp";
import { transcriptRecords, type TranscriptIssue } from "./transcript-lines";
import { createReadStream } from "node:fs";
import { transcriptFiles } from "./transcript-files";
import path from "node:path";
import { FileParseCache } from "./file-parse-cache";
import { basenameAnySeparator, plainClaudeProjectName } from "../shared/projectName";
import { projectIdFromCwd } from "../shared/projectIdentity";

export interface ModelTokens {
  /** Subset of cacheCreationTokens. Absent when the transcript lacks a reliable split. */
  cacheCreation1hTokens?: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

export interface AggregatedTokens {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  modelNames: string[];
  perModel: Record<string, ModelTokens>;
  costUSD: number;
  hasCostUSD: boolean;
}

export interface ClaudeUsageEntry extends ModelTokens, PriceEvidence {
  partialPricing?: boolean;
  speed?: "standard" | "fast";
  provider: "claude";
  timestamp: string;
  model: string;
  project: string;
  projectName?: string;
  projectId?: string;
  session: string;
  costUSD?: number;
  inputCostUSD?: number;
  outputCostUSD?: number;
  cacheCreationCostUSD?: number;
  cacheReadCostUSD?: number;
  pricingVersion?: string;
  sourceEventId?: string;
}

const claudeFileCache = new FileParseCache<ClaudeCandidate[]>();

const EMPTY: Omit<AggregatedTokens, "modelNames" | "perModel"> = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  costUSD: 0,
  hasCostUSD: false,
};

export async function readClaudeTokensForPeriod(
  projectsDir: string | string[],
  billingStart: Date,
): Promise<AggregatedTokens> {
  const entries = await readClaudeUsageEntriesForPeriod(projectsDir, billingStart);
  return aggregateClaudeEntries(entries);
}

export async function readClaudeUsageEntriesForPeriod(
  projectsDir: string | string[],
  billingStart: Date,
  billingEnd?: Date,
): Promise<ClaudeUsageEntry[]> {
  const refs = await listClaudeSourceFiles(projectsDir);
  return readClaudeUsageEntriesFromFiles(refs, billingStart, billingEnd);
}

export interface SourceFileRef {
  file: string;     // absoluter Pfad zur .jsonl-Datei
  baseDir: string;  // projectsDir, aus dem die Datei stammt
}

/** Lists every Claude usage .jsonl source file across the given project dirs. */
export async function listClaudeSourceFiles(projectsDir: string | string[]): Promise<SourceFileRef[]> {
  const dirs = Array.isArray(projectsDir) ? projectsDir : [projectsDir];
  const refs: SourceFileRef[] = [];
  for (const dir of dirs) {
    try {
      for (const ref of await transcriptFiles(dir, false)) refs.push(ref);
    } catch { continue; }
  }
  return refs;
}

export interface StrictClaudeReaderDependencies {
  onIssue?: (kind: TranscriptIssue) => void;
  onInherited?: (original: ClaudeUsageEntry, copy: ClaudeUsageEntry) => void;
  createReadStream?: (filePath: string, options: { encoding: BufferEncoding }) => NodeJS.ReadableStream;
}

/** Strict ingestion listing: configured directory I/O errors propagate. */
export async function listClaudeSourceFilesStrict(projectsDir: string | string[]): Promise<SourceFileRef[]> {
  const dirs = Array.isArray(projectsDir) ? projectsDir : [projectsDir];
  const refs: SourceFileRef[] = [];
  for (const dir of dirs) {
    for (const ref of await transcriptFiles(dir, false)) refs.push(ref);
  }
  return refs;
}

/**
 * Resolve repeated request snapshots across files before applying time bounds.
 */
export async function readClaudeUsageEntriesFromFiles(refs: SourceFileRef[], billingStart?: Date, billingEnd?: Date): Promise<ClaudeUsageEntry[]> {
  return readClaudeEntries(refs, billingStart, billingEnd, false);
}

/** Strict ingestion reader: outer stream errors propagate and failed parses are not cached. */
export async function readClaudeUsageEntriesFromFilesStrict(
  refs: SourceFileRef[],
  billingStart?: Date,
  dependencies: StrictClaudeReaderDependencies = {},
): Promise<ClaudeUsageEntry[]> {
  return readClaudeEntries(refs, billingStart, undefined, true, dependencies);
}

async function readClaudeEntries(
  refs: SourceFileRef[],
  billingStart: Date | undefined,
  billingEnd: Date | undefined,
  strict: boolean,
  dependencies: StrictClaudeReaderDependencies = {},
): Promise<ClaudeUsageEntry[]> {
  const candidates: ClaudeCandidate[] = [];
  const cached = strict ? undefined : claudeFileCache.startScan(refs);
  for (const ref of refs) {
    const parsed = cached
      ? await cached(ref.file, () => processJsonlFile(ref.file, ref.baseDir))
      : await processJsonlFile(ref.file, ref.baseDir, true, dependencies);
    for (const candidate of parsed) candidates.push(candidate);
  }
  return selectClaudeUsage(candidates, billingStart, billingEnd);
}

export function aggregateClaudeEntries(entries: ClaudeUsageEntry[]): AggregatedTokens {
  const totals = { ...EMPTY, inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
  const modelSet = new Set<string>();
  const perModel: Record<string, ModelTokens> = {};
  let costUSD = 0;
  let hasCostUSD = false;

  for (const entry of entries) {
    totals.inputTokens += entry.inputTokens;
    totals.outputTokens += entry.outputTokens;
    totals.cacheCreationTokens += entry.cacheCreationTokens;
    totals.cacheReadTokens += entry.cacheReadTokens;
    if (entry.costUSD !== undefined) {
      costUSD += entry.costUSD;
      hasCostUSD = true;
    }
    if (entry.model) {
      modelSet.add(entry.model);
      const m = perModel[entry.model] ?? (perModel[entry.model] = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 });
      m.inputTokens += entry.inputTokens;
      m.outputTokens += entry.outputTokens;
      m.cacheCreationTokens += entry.cacheCreationTokens;
      m.cacheReadTokens += entry.cacheReadTokens;
    }
  }

  return { ...totals, modelNames: Array.from(modelSet), perModel, costUSD, hasCostUSD };
}


async function processJsonlFile(
  filePath: string,
  projectsDir: string,
  strict = false,
  dependencies: StrictClaudeReaderDependencies = {},
): Promise<ClaudeCandidate[]> {
  const result: ClaudeCandidate[] = [];
  try {
    const input = (dependencies.createReadStream ?? createReadStream)(filePath, { encoding: "utf8" });
    for await (const entry of transcriptRecords(input, dependencies.onIssue)) {
      const parsed = processEntry(entry, filePath, projectsDir, dependencies.onIssue);
      if (!parsed) continue;
      if (parsed.inheritedFrom) dependencies.onInherited?.(parsed.entry, { ...parsed.entry, session: parsed.inheritedFrom });
      result.push(parsed);
    }
  } catch (error) {
    if (strict) throw error;
    // file not found or read error — return what was collected so far
  }
  return result;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

interface CacheSplit { total: number; oneHour: number }

function cacheSplit(value: unknown): CacheSplit | undefined {
  const split = object(value);
  if (!split) return undefined;
  const short = split.ephemeral_5m_input_tokens;
  const long = split.ephemeral_1h_input_tokens;
  if (short === undefined && long === undefined) return undefined;
  for (const n of [short, long]) {
    if (n !== undefined && (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)) return undefined;
  }
  const total = positiveNumber(short) + positiveNumber(long);
  return Number.isSafeInteger(total) ? { total, oneHour: positiveNumber(long) } : undefined;
}

function iterationSplit(iterations: unknown): CacheSplit | undefined {
  if (!Array.isArray(iterations)) return;
  // The parent split can describe just the first message in an advisor turn.
  let sum: CacheSplit | undefined;
  for (const value of iterations) {
    const iteration = object(value);
    if (iteration?.type !== "message") continue;
    const writes = cacheSplit(iteration.cache_creation);
    if (!writes) return;
    sum ??= { total: 0, oneHour: 0 };
    sum.total += writes.total;
    sum.oneHour += writes.oneHour;
    if (!Number.isSafeInteger(sum.total)) return;
  }
  return sum;
}

function counts(usage: Record<string, unknown>): ModelTokens {
  const parent = cacheSplit(usage.cache_creation);
  const messages = iterationSplit(usage.iterations);
  const total = usage.cache_creation_input_tokens !== undefined
    ? positiveNumber(usage.cache_creation_input_tokens) : messages?.total ?? parent?.total ?? 0;
  const split = messages?.total === total ? messages : parent?.total === total ? parent : undefined;
  return {
    inputTokens: positiveNumber(usage.input_tokens),
    outputTokens: positiveNumber(usage.output_tokens),
    cacheCreationTokens: total,
    ...(total && split ? { cacheCreation1hTokens: split.oneHour } : {}),
    cacheReadTokens: positiveNumber(usage.cache_read_input_tokens),
  };
}

function hasUsage(tokens: ModelTokens): boolean {
  return tokens.inputTokens + tokens.outputTokens + tokens.cacheReadTokens + tokens.cacheCreationTokens > 0;
}

function processEntry(
  outer: Record<string, unknown>,
  filePath: string,
  projectsDir: string,
  onIssue?: (kind: TranscriptIssue) => void,
): ClaudeCandidate | null {
  if (!outer) return null;
  const wrapped = outer.type === "progress" ? object(object(outer.data)?.message) : undefined;
  const entry = wrapped ?? outer;
  const message = object(entry.message);
  const usage = object(message?.usage);
  if (!message || !usage) return null;
  const timestamp = text(entry.timestamp) ?? text(outer.timestamp);
  if (!timestamp || !usageTimestamp(timestamp)) { onIssue?.("invalidUsage"); return null; }

  const parts = path.relative(projectsDir, filePath).split(/[\\/]/).filter(Boolean);
  const fileBase = path.basename(filePath, ".jsonl");
  const project = parts[0] ?? "unknown";
  const projectName = basenameAnySeparator(entry.cwd ?? outer.cwd) ?? plainClaudeProjectName(project);
  const localSession = text(entry.sessionId) ?? text(outer.sessionId)
    ?? (fileBase === "chat" && parts.length >= 3 ? parts[parts.length - 2] : fileBase);
  // The SDK marks individual inherited messages. A same-session reference
  // or a malformed marker does not establish a copy.
  const original = text(object(entry.forkedFrom ?? outer.forkedFrom)?.sessionId);
  const child = text(entry.sessionId) ?? text(outer.sessionId);
  const msgId = text(message.id);
  // Use the original identity even when the parent arrives later. A marker
  // without a stable message identifier cannot safely merge two requests.
  const inherited = !!(original && child && msgId && original.trim() !== child.trim());
  const session = inherited ? original!.trim() : localSession;
  const projectId = projectIdFromCwd(entry.cwd ?? outer.cwd);
  const common = { provider: "claude" as const, timestamp, project, session,
    ...(projectName ? { projectName } : {}), ...(projectId ? { projectId } : {}) };
  const cost = entry.costUSD;
  const tokens = counts(usage);
  const advisors: ClaudeUsageEntry[] = [];
  if (Array.isArray(usage.iterations)) {
    for (const value of usage.iterations) {
      const iteration = object(value);
      // Auto-compact copies retain the original iterations under zeroed counters.
      // An advisor alone is legitimate and cannot establish a replay.
      if (iteration?.type === "message" && usage.input_tokens === 0 && usage.output_tokens === 0
        && !hasUsage(tokens) && hasUsage(counts(iteration))) return null;
      if (iteration?.type !== "advisor_message") continue;
      advisors.push({ ...common, model: text(iteration.model) ?? "unknown", ...counts(iteration) });
    }
  }
  return {
    entry: {
      ...common, model: text(message.model) ?? "unknown", ...tokens,
      ...(text(message.model) ? { modelOrigin: "reported" as const } : {}),
      ...(usage.speed === "fast" || usage.speed === "standard" ? { speed: usage.speed } : {}),
      ...(msgId ? { sourceEventId: msgId } : {}),
      ...(typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? { costUSD: cost, priceOrigin: "recorded" as const } : {}),
    },
    request: text(entry.requestId), uuid: text(entry.uuid), parent: text(entry.parentUuid),
    sidechain: entry.isSidechain === true || outer.isSidechain === true,
    nested: !!wrapped, ...(inherited ? { inheritedFrom: localSession } : {}),
    advisors,
  };
}

function positiveNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

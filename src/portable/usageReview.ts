import fs from "node:fs/promises";
import path from "node:path";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import {
  createCodexScan, preferActiveCodexSessions, type CodexSourceFileRef, type CodexTokenEvent,
} from "../pricing/codex-log-reader";
import { readClaudeUsageEntriesFromFilesStrict } from "../pricing/jsonl-reader";
import { readVerifiedRates } from "../pricing/portableCost";
import { transcriptFiles } from "../pricing/transcript-files";
import type { TranscriptIssue } from "../pricing/transcript-lines";
import { fromClaudeEntries, fromCodexEvents } from "./eventAdapters";
import { readOnlyPartitions } from "./duplicatePreview";
import { monthKeyOf, sanitizePortableEvent } from "./usageEventCodec";
import { UsageComparison } from "./usageComparison";
import { ClaudeClaims } from "./claudeClaims";
import type { PortableUsageEvent as Event } from "./types";

export interface UsageReviewInput {
  usageDir: string;
  priceHistory?: string;
  claudeProjectsDirs: string[];
  codexSessionsDirs: string[];
}

function coverage() {
  return {
    roots: 0, unreadableRoots: 0, files: 0, completeFiles: 0, compressed: 0, decoded: 0,
    shadowed: 0, ignoredLinks: 0, changed: 0, unreadable: 0, invalidJson: 0, unfinishedLine: 0,
    invalidUsage: 0, unsupportedUsage: 0, unpairedRecord: 0, repeatedCounters: 0,
    inherited: 0, uncertainForks: 0, uncertainEvents: 0, missingParents: 0, headless: 0, compressedEvents: 0,
    incompleteDays: [] as string[],
  };
}
type Coverage = ReturnType<typeof coverage>;
type Ref = CodexSourceFileRef;

async function files(roots: string[], stats: Coverage, codex: boolean) {
  const found: Ref[] = [];
  for (const baseDir of new Set(roots.map(root => path.resolve(root)))) {
    stats.roots++;
    try {
      if (!(await fs.lstat(path.dirname(baseDir))).isDirectory()) throw new Error("Invalid transcript home");
      for (const ref of await transcriptFiles(baseDir, codex, () => stats.ignoredLinks++)) found.push(ref);
    } catch { stats.unreadableRoots++; }
  }
  const refs = codex ? preferActiveCodexSessions(found) : found;
  stats.files = refs.length;
  stats.shadowed = found.length - refs.length;
  stats.compressed = refs.filter(ref => ref.file.endsWith(".zst")).length;
  return refs.sort((a, b) => a.file.localeCompare(b.file));
}

async function stamp(file: string) {
  const stat = await fs.lstat(file, { bigint: true });
  if (!stat.isFile()) throw new Error("Expected a regular file");
  return [stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join("-");
}

function incomplete(stats: Coverage, ref: Ref) {
  const day = /^rollout-(\d{4}-\d{2}-\d{2})T/.exec(path.basename(ref.file))?.[1];
  if (day && !stats.incompleteDays.includes(day)) stats.incompleteDays.push(day);
}

async function stableRead<T>(ref: Ref, stats: Coverage, read: () => Promise<T>): Promise<T | undefined> {
  const issues = stats.invalidJson + stats.unfinishedLine + stats.unsupportedUsage + stats.invalidUsage;
  try {
    const before = await stamp(ref.file);
    const result = await read();
    if (await stamp(ref.file) !== before) {
      stats.changed++;
      incomplete(stats, ref);
      return;
    }
    stats.completeFiles++;
    if (ref.file.endsWith(".zst")) stats.decoded++;
    if (issues < stats.invalidJson + stats.unfinishedLine + stats.unsupportedUsage + stats.invalidUsage) incomplete(stats, ref);
    return result;
  } catch {
    stats.unreadable++;
    incomplete(stats, ref);
  }
}

async function compareClaude(refs: Ref[], stats: Coverage, compare: UsageComparison, step: () => void) {
  const claims = new ClaudeClaims();
  const events: Event[] = [];
  for (const ref of refs) {
    const copies: Array<[Event, Event]> = [];
    const result = await stableRead(ref, stats, async () => {
      const entries = await readClaudeUsageEntriesFromFilesStrict([ref], undefined, {
        onIssue: kind => stats[kind]++,
        onInherited: (original, copy) => copies.push([fromClaudeEntries([copy])[0], fromClaudeEntries([original])[0]]),
      });
      return { entries, rows: fromClaudeEntries(entries) };
    });
    if (result) {
      stats.inherited += copies.length;
      for (const [copy, original] of copies) compare.possibleCopy(copy, original);
      claims.collect(ref.file, result.entries, result.rows);
      for (const event of result.rows) events.push(event);
    }
    step();
  }
  claims.resolve({ schemaVersion: 1, sources: {} });
  for (const event of events) if (claims.includes(event)) await compare.compare(event);
}

async function compareCodex(refs: Ref[], stats: Coverage, compare: UsageComparison, step: () => void) {
  const copies: Array<[CodexTokenEvent, CodexTokenEvent | undefined, boolean]> = [];
  const scan = createCodexScan(refs, {
    onIssue: (kind: TranscriptIssue) => stats[kind]++,
    onRepeatedUsage: (repeat, previous) => {
      stats.repeatedCounters++;
      if (Date.parse(repeat.timestamp) > Date.parse(previous.timestamp)) copies.push([repeat, previous, true]);
    },
    onReplay: (copy, original) => { stats.inherited++; copies.push([copy, original, false]); },
    onUncertainFork: (count, missing) => {
      stats.uncertainForks++;
      stats.uncertainEvents += count;
      if (missing) stats.missingParents++;
    },
    onHeadless: () => { stats.headless++; },
  });
  for (const ref of refs) {
    copies.length = 0;
    const result = await stableRead(ref, stats, async () => {
      const entries = await scan(ref);
      return { entries, rows: fromCodexEvents(entries) };
    });
    if (result) {
      const compressed = ref.file.endsWith(".zst");
      if (compressed) stats.compressedEvents += result.rows.length;
      const retained = new Set(result.rows.map(row => row.occurredAt));
      for (const [copy, original, repeated] of copies) {
        const [candidate] = fromCodexEvents([copy]);
        const owner = original && fromCodexEvents([original])[0];
        if (repeated && (retained.has(candidate.occurredAt) || !owner || !retained.has(owner.occurredAt))) continue;
        compare.possibleCopy(candidate, owner, repeated ? "repeatedSnapshots" : undefined);
      }
      for (const [index, row] of result.rows.entries()) {
        await compare.compare(row, compressed, result.entries[index].headless === true);
      }
    }
    step();
  }
}

export type ReviewProgress = { completed: number; total: number };
export type UsageReview = Awaited<ReturnType<typeof reviewUsage>>;

/** Audit raw history without opening the store, acquiring locks, replaying
 * journals, fetching prices or writing any cache. Return only aggregates. */
export async function reviewUsage(input: UsageReviewInput, progress?: (state: ReviewProgress) => void) {
  const { usageDir } = input;
  if (!(await fs.lstat(path.dirname(usageDir))).isDirectory()) throw new Error("Invalid history directory");
  const partitions = await readOnlyPartitions(usageDir);
  const history = await readVerifiedRates(input.priceHistory);
  const comparison = new UsageComparison(history);
  let invalidRows = 0;
  for (const { file, month } of partitions) {
    const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      let event: Event | undefined;
      try { event = sanitizePortableEvent(JSON.parse(line)).event; } catch { /* counted below */ }
      if (!event || monthKeyOf(event.occurredAt) !== month) invalidRows++;
      else comparison.store(event);
    }
  }
  if (JSON.stringify(partitions) !== JSON.stringify(await readOnlyPartitions(usageDir))) throw new Error("Store changed");
  const claude = coverage(), codex = coverage();
  const projects = await files(input.claudeProjectsDirs, claude, false);
  const sessions = await files(input.codexSessionsDirs, codex, true);
  let completed = 0;
  const total = projects.length + sessions.length;
  progress?.({ completed, total });
  function step() {
    completed++;
    if (completed % 25 === 0 || completed === total) progress?.({ completed, total });
  }
  await compareClaude(projects, claude, comparison, step);
  await compareCodex(sessions, codex, comparison, step);
  const changedSinceStart = JSON.stringify(partitions) !== JSON.stringify(await readOnlyPartitions(usageDir));
  return {
    asOf: new Date().toISOString(), changedSinceStart, partitions: partitions.length, invalidRows,
    historicalRates: history.size, coverage: { claude, codex }, ...comparison.finish(),
  };
}

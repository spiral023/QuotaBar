import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { getPortableUsageDir } from "../config/paths";
import { sessionKey } from "../portable/eventIdentity";
import { preferActiveCodexSessions, rolloutFileId, type CodexSourceFileRef } from "../pricing/codex-log-reader";
import { transcriptFiles } from "../pricing/transcript-files";
import { transcriptRecords } from "../pricing/transcript-lines";
import { compressedRollout } from "../pricing/zstd-rollout";
import { projectKey } from "../shared/projectIdentity";
import { CodexTurns, type TurnSample } from "./codexTurns";
import { visitUsage, type InsightFilter } from "./readOnlyUsage";
import { addTools, emptyTools } from "./turnTools";

async function version(file: string) {
  const stat = await fs.lstat(file, { bigint: true });
  if (!stat.isFile()) throw new Error("Invalid transcript");
  return { mtime: Number(stat.mtimeMs), key: [stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join("-") };
}

async function parse(ref: CodexSourceFileRef, filter: InsightFilter, revision: string) {
  const expected = path.basename(ref.file).startsWith("rollout-") ? rolloutFileId(ref) : undefined;
  const turns = new CodexTurns(expected);
  const input = ref.file.endsWith(".zst") ? compressedRollout(ref.file) : createReadStream(ref.file, { encoding: "utf8" });
  let damaged = false;
  for await (const entry of transcriptRecords(input, () => { damaged = true; })) turns.observe(entry);
  if (damaged || revision !== (await version(ref.file)).key) throw new Error("Incomplete or changed transcript");
  return turns.finish(filter);
}

function median(sorted: number[]) {
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : sorted[mid - 1] / 2 + sorted[mid] / 2;
}

function summarize(samples: TurnSample[]) {
  const durations: number[] = [], firstTokens: number[] = [];
  let elapsedMs = 0, outputTokens = 0;
  const tools = emptyTools();
  for (const sample of samples) {
    durations.push(sample.duration);
    elapsedMs += sample.duration;
    outputTokens += sample.output;
    if (sample.first !== null) firstTokens.push(sample.first);
    addTools(tools, sample.tools, sample.at - sample.duration, sample.at);
  }
  durations.sort((a, b) => a - b);
  firstTokens.sort((a, b) => a - b);
  if (!Number.isSafeInteger(elapsedMs) || !Number.isSafeInteger(outputTokens)) throw new Error("Turn totals exceed the supported range");
  return {
    samples: samples.length, elapsedMs, outputTokens, tools,
    tokensPerSecond: elapsedMs ? outputTokens / elapsedMs * 1000 : null,
    medianDurationMs: median(durations), firstTokenSamples: firstTokens.length, medianFirstTokenMs: median(firstTokens),
    p95DurationMs: durations.length >= 20 ? durations[Math.ceil(0.95 * durations.length) - 1] : null,
  };
}

export interface TurnProgress { processed: number; total: number; samples: number }

/** Explicit diagnostic only. Roots come from configured agent homes, never from renderer input.
 * A completion can follow the last billable request by days. Include older matching sessions
 * whose source was updated since the selected period began. */
export async function readTurnDetails(filter: InsightFilter, dirs: string[], root = getPortableUsageDir(),
  progress?: (update: TurnProgress) => void) {
  const stats = { missingSessions: 0, skippedFiles: 0, ambiguousSessions: 0, rejected: 0, scanned: 0 };
  if (filter.provider === "claude" || filter.projectName === null) return { ...stats, ...summarize([]) };
  const sessions = new Map<string, { selected: boolean; other: boolean; recent: boolean }>();
  const earliest = filter.since ? Date.parse(filter.since + "T00:00:00Z") - 86400000 : -Infinity;
  // Retain a small index, never the entire event history alongside a transcript.
  await visitUsage(root, undefined, filter.until, (event, at) => {
    if (event.provider !== "codex" || event.synthetic) return;
    const activity = sessions.get(event.sessionKey) ?? { selected: false, other: false, recent: false };
    if (filter.projectName === undefined || projectKey(event.projectName, event.projectId) === filter.projectName) {
      activity.selected = true;
      if (at >= earliest) activity.recent = true;
    } else activity.other = true;
    sessions.set(event.sessionKey, activity);
  });
  if (![...sessions.values()].some(session => session.selected)) return { ...stats, ...summarize([]) };
  const refs: CodexSourceFileRef[] = [];
  for (const dir of dirs) {
    try {
      for (const ref of await transcriptFiles(dir, true, () => { stats.skippedFiles++; })) refs.push(ref);
    } catch { stats.skippedFiles++; }
  }
  const found = new Set<string>(), owners = new Set<string>();
  const samples: TurnSample[] = [];
  const selected = preferActiveCodexSessions(refs).flatMap(ref => {
    const key = sessionKey("codex", path.basename(ref.file.replace(/\.zst$/, ""), ".jsonl"));
    const session = sessions.get(key);
    if (!session?.selected) return [];
    found.add(key);
    return [{ session, ref }];
  });
  let nextUpdate = 0;
  for (const [index, { session, ref }] of selected.entries()) {
    if (progress && Date.now() >= nextUpdate) {
      progress({ processed: index, total: selected.length, samples: samples.length });
      nextUpdate = Date.now() + 300;
    }
    try {
      const current = await version(ref.file);
      if (!session.recent && current.mtime < earliest) continue;
      if (session.other) { stats.ambiguousSessions++; continue; }
      const result = await parse(ref, filter, current.key);
      if (owners.has(result.owner)) continue;
      owners.add(result.owner);
      stats.scanned++;
      stats.rejected += result.rejected;
      for (const sample of result.samples) samples.push(sample);
    } catch { stats.skippedFiles++; }
  }
  progress?.({ processed: selected.length, total: selected.length, samples: samples.length });
  for (const [key, session] of sessions) if (session.selected && session.recent && !found.has(key)) stats.missingSessions++;
  return { ...stats, ...summarize(samples) };
}

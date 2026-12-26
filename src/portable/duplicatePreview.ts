import * as fs from "node:fs/promises";
import path from "node:path";
import { readCodexTokensFromFilesStrict, preferActiveCodexSessions, type CodexSourceFileRef, type CodexTokenEvent } from "../pricing/codex-log-reader";
import { fromCodexEvents } from "./eventAdapters";
import { monthKeyOf, sanitizePortableEvent, TOKEN_FIELDS } from "./usageEventCodec";
import type { PortableUsageEvent } from "./types";

function sameUsage(a: PortableUsageEvent, b: PortableUsageEvent): boolean {
  return a.model === b.model && a.sessionKey === b.sessionKey && TOKEN_FIELDS.every(key => a[key] === b[key]);
}

async function listLogs(baseDir: string, dir = baseDir, refs: CodexSourceFileRef[] = []) {
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory()) throw new Error("Expected a regular directory");
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) await listLogs(baseDir, file, refs);
    if (entry.isFile() && entry.name.endsWith(".jsonl")) refs.push({ baseDir, file });
  }
  return refs;
}

// Never call store.read(): opening the store can recover transactions and clean temporary files.
async function partitions(root: string) {
  const dir = path.join(root, "events");
  if (!(await fs.lstat(root)).isDirectory() || !(await fs.lstat(dir)).isDirectory()) throw new Error("Invalid store");
  if ((await fs.readdir(root)).includes("pending-store-transaction.json")) throw new Error("Pending transaction");
  const files = [];
  for (const name of (await fs.readdir(dir)).sort()) {
    if (!/^\d{4}-(0[1-9]|1[0-2])\.jsonl$/.test(name)) continue;
    const file = path.join(dir, name);
    const stat = await fs.lstat(file, { bigint: true });
    if (!stat.isFile()) throw new Error("Expected a regular partition");
    files.push({ file, month: name.slice(0, 7), version: [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("-") });
  }
  return files;
}

/** Diagnostic only. Return counts, never paths, prompts, event IDs or session keys. */
export async function previewDuplicates(root: string, sessionDirs: string[]) {
  const refs = preferActiveCodexSessions((await Promise.all(sessionDirs.map(dir => listLogs(dir)))).flat());
  const owners = new Map<string, number>();
  for (const ref of refs) {
    const key = path.basename(ref.file).toLowerCase();
    owners.set(key, (owners.get(key) ?? 0) + 1);
  }
  const pairs: Array<{ repeat: PortableUsageEvent; original: PortableUsageEvent }> = [];
  const wanted = new Set<string>();
  const covered = new Set<string>();
  let skippedFiles = 0, repeatedRecords = 0;
  for (const ref of refs) {
    if (owners.get(path.basename(ref.file).toLowerCase()) !== 1) { skippedFiles++; continue; }
    const repeats: Array<[CodexTokenEvent, CodexTokenEvent]> = [];
    const before = await fs.lstat(ref.file, { bigint: true });
    const parsed = await readCodexTokensFromFilesStrict([ref], undefined, {
      onRepeatedUsage: (repeat, previous) => repeats.push([repeat, previous]),
    });
    const after = await fs.lstat(ref.file, { bigint: true });
    if (before.ctimeNs !== after.ctimeNs || before.size !== after.size || before.ino !== after.ino) {
      skippedFiles++;
      continue;
    }
    const retained = fromCodexEvents(parsed);
    if (retained.length) covered.add(retained[0].sessionKey);
    repeatedRecords += repeats.length;
    const times = new Set(retained.map(e => e.occurredAt));
    for (const [candidate, prior] of repeats) {
      const index = parsed.indexOf(prior);
      if (index < 0 || prior.compactionResponseId) continue;
      const original = retained[index];
      const [repeat] = fromCodexEvents([candidate]);
      if (times.has(repeat.occurredAt) || !sameUsage(original, repeat)
        || Date.parse(original.occurredAt) >= Date.parse(repeat.occurredAt)
        || !(repeat.inputTokens + repeat.cacheReadTokens + repeat.cacheCreationTokens + repeat.outputTokens)) continue;
      pairs.push({ repeat, original });
      wanted.add(repeat.id);
      wanted.add(original.id);
    }
  }

  const files = await partitions(root);
  const seen = new Set<string>();
  const collisions = new Set<string>();
  const stored = new Map<string, PortableUsageEvent>();
  let invalidRows = 0, repeatedIds = 0, codexRows = 0, matchedSessionRows = 0;
  for (const { file, month } of files) {
    for (const line of (await fs.readFile(file, "utf8")).split("\n")) {
      if (!line.trim()) continue;
      let event: PortableUsageEvent | undefined;
      try { event = sanitizePortableEvent(JSON.parse(line)).event; } catch { /* counted below */ }
      if (!event || monthKeyOf(event.occurredAt) !== month) { invalidRows++; continue; }
      if (seen.has(event.id)) { repeatedIds++; collisions.add(event.id); continue; }
      seen.add(event.id);
      if (event.source !== "codex-log" || event.provider !== "codex" || event.synthetic) continue;
      codexRows++;
      if (covered.has(event.sessionKey)) matchedSessionRows++;
      if (wanted.has(event.id)) stored.set(event.id, event);
    }
  }
  if (JSON.stringify(files) !== JSON.stringify(await partitions(root))) throw new Error("Store changed");

  const matches = (e: PortableUsageEvent) => {
    const row = stored.get(e.id);
    return row && !collisions.has(e.id) && row.occurredAt === e.occurredAt && sameUsage(row, e);
  };
  const counted = new Set<string>();
  const byMonth: Record<string, { rows: number; tokens: number; knownUSD: number; unpriced: number }> = {};
  for (const { repeat, original } of pairs) {
    if (counted.has(repeat.id) || !matches(repeat) || !matches(original)) continue;
    counted.add(repeat.id);
    const row = stored.get(repeat.id)!;
    const bucket = byMonth[monthKeyOf(row.occurredAt)] ??= { rows: 0, tokens: 0, knownUSD: 0, unpriced: 0 };
    bucket.rows++;
    bucket.tokens += row.inputTokens + row.cacheReadTokens + row.cacheCreationTokens + row.outputTokens;
    if (row.costUSD === undefined) bucket.unpriced++;
    else bucket.knownUSD += row.costUSD;
  }
  return { previewOnly: true, partitions: files.length, distinctIds: seen.size, repeatedIds, invalidRows,
    codexRows, matchedSessionRows, sourceFiles: refs.length, skippedFiles, repeatedRecords,
    candidates: counted.size, byMonth };
}

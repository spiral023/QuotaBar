import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fromCodexEvents } from "../src/portable/eventAdapters";
import { ingestPortableUsage } from "../src/portable/ingestion";
import { PortableUsageStore } from "../src/portable/usageStore";
import { reviewUsage } from "../src/portable/usageReview";
import { listCodexSourceFilesStrict, readCodexTokensFromFilesStrict, readCodexTokensForPeriod } from "../src/pricing/codex-log-reader";
import { compressedRollout } from "../src/pricing/zstd-rollout";

let root: string, dir: string, archive: string, usageDir: string, projects: string;
const timestamp = (hour: number) => new Date(Date.UTC(2026, 11, 1, hour)).toISOString();
const model = "gpt-5.4";
const typed = (hour: number, input_tokens = 100) => ({
  type: "result", model, timestamp: timestamp(hour), usage: { input_tokens, output_tokens: 20 },
});
const lines = (...events: unknown[]) => events.map(event => JSON.stringify(event)).join("\n") + "\n";
const encode = (text: string | Buffer) => zstdCompressSync(Buffer.from(text));
const meta = (id: string, forked_from_id?: string) => ({ type: "session_meta", payload: { id, forked_from_id } });
function count(hour: number, input = 100, total = input, response_id?: string) {
  return { type: "event_msg", timestamp: timestamp(hour), payload: { type: "token_count", info: {
    model, response_id, last_token_usage: { input_tokens: input, output_tokens: 20 },
    total_token_usage: { input_tokens: total, output_tokens: 20 * (total === input ? 1 : 2) },
  } } };
}
const inputs = () => ({ codexSessionsDirs: [dir, archive], claudeProjectsDirs: [projects] });
const ingest = (protectExistingHistory = false) => ingestPortableUsage({
  store: new PortableUsageStore(usageDir), ...inputs(), protectExistingHistory,
});
const history = () => new PortableUsageStore(usageDir).read();
const preview = () => reviewUsage({ usageDir, ...inputs() });
const strict = async () => readCodexTokensFromFilesStrict(await listCodexSourceFilesStrict([dir, archive]));
const volumes = async () => (await history()).map(row => row.inputTokens).sort((a, b) => a - b);

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "quota-review-"));
  dir = path.join(root, "sessions");
  archive = path.join(root, "archived_sessions");
  projects = path.join(root, "projects");
  usageDir = path.join(root, "usage");
  for (const target of [dir, archive, projects, path.join(usageDir, "events")]) await mkdir(target, { recursive: true });
});
afterEach(async () => { await rm(root, { force: true, recursive: true }); });

describe("compressed Codex rollouts", () => {
  it.each(["active", "archived"])("imports %s frames once with stable session identity", async location => {
    const file = path.join(location === "active" ? dir : archive, "sample.jsonl.zst");
    await writeFile(file, encode(lines(typed(0))));
    expect(await ingest()).toMatchObject({ inserted: 1, errors: [] });
    expect(await ingest()).toMatchObject({ changed: 0, inserted: 0, updated: 0 });
    const [stored] = await history();
    expect((await strict())[0]).toMatchObject({ session: "sample", totalTokens: 120 });
    await writeFile(path.join(dir, "sample.jsonl"), lines(typed(0)));
    expect((await strict())).toHaveLength(1);
    expect(await ingest()).toMatchObject({ inserted: 0, updated: 0, errors: [] });
    expect(await history()).toEqual([stored]);
  });

  it("prefers an active compressed copy to archived plain and a plain sibling to a broken archive", async () => {
    await writeFile(path.join(dir, "sample.jsonl.zst"), encode(lines(typed(1, 200))));
    await writeFile(path.join(archive, "sample.jsonl"), lines(typed(1, 300)));
    expect(await strict()).toMatchObject([{ inputTokens: 200 }]);
    await writeFile(path.join(dir, "sample.jsonl"), lines(typed(1, 400)));
    await writeFile(path.join(dir, "sample.jsonl.zst"), Buffer.from("broken"));
    expect(await strict()).toMatchObject([{ inputTokens: 400 }]);
    expect(await preview()).toMatchObject({ coverage: { codex: { shadowed: 2, files: 1 } } });
  });

  it("decodes a multi-frame UTF-8 stream, skippable frames and large blocks without writing files", async () => {
    const file = path.join(dir, "multi.jsonl.zst");
    const bytes = Buffer.from(lines({ ...typed(1), content: "ü" + "a".repeat(300000) }, typed(2, 900)));
    const split = bytes.indexOf("ü") + 1;
    const skip = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 2, 0, 0, 0, 1, 2]);
    await writeFile(file, Buffer.concat([encode(bytes.subarray(0, split)), skip, encode(bytes.subarray(split))]));
    expect((await strict()).map(row => row.inputTokens)).toEqual([100, 900]);
    expect(await readdir(dir)).toEqual(["multi.jsonl.zst"]);
    await expect(compressedRollout(file, 100).toArray()).rejects.toThrow("decoded size limit");
  });

  it.each(["truncated", "garbage", "empty", "wrong magic", "trailing partial frame"])(
    "rejects %s without importing a readable prefix and retries after repair", async kind => {
      const file = path.join(dir, "rollout-2026-12-01T00-00-00-part.jsonl.zst");
      const first = encode(lines(typed(1)));
      const second = encode(lines(typed(2, 400)));
      const bad = kind === "empty" ? Buffer.alloc(0) : kind === "wrong magic" ? Buffer.alloc(10)
        : kind === "truncated" ? first.subarray(0, -1) : Buffer.concat([first, kind === "garbage" ? Buffer.alloc(5) : second.subarray(0, -1)]);
      await writeFile(file, bad);
      await expect(strict()).rejects.toThrow();
      expect(await readCodexTokensForPeriod(dir, new Date(0))).toEqual([]);
      expect((await ingest()).errors.map(error => error.message)).toEqual(["read_failed"]);
      expect(await history()).toHaveLength(0);
      expect((await preview()).coverage.codex).toMatchObject({ compressed: 1, decoded: 0, unreadable: 1, incompleteDays: ["2026-12-01"] });
      await writeFile(file, Buffer.concat([first, second]));
      expect(await ingest()).toMatchObject({ inserted: 2, errors: [] });
      expect(await volumes()).toEqual([100, 400]);
    },
  );

  it("keeps a stable event ID as a rollout moves, is compressed and grows", async () => {
    const active = path.join(dir, "old.jsonl");
    await writeFile(active, lines(typed(0)));
    await ingest();
    const [original] = await history();
    await rename(active, path.join(root, "outside"));
    await writeFile(path.join(archive, "old.jsonl.zst"), encode(lines(typed(0), typed(2))));
    expect(await ingest()).toMatchObject({ inserted: 1, updated: 0, errors: [] });
    expect((await history()).map(row => row.id)).toContain(original.id);
    expect(await ingest()).toMatchObject({ changed: 0, inserted: 0, updated: 0 });
  });
});

describe("headless requests and linked forks", () => {
  it("only accepts known top-level and response envelopes and does not add reasoning to output twice", async () => {
    const file = path.join(dir, "headless.jsonl");
    const usage = { input_tokens: 100, output_tokens: 20, input_tokens_details: { cached_tokens: 40 }, output_tokens_details: { reasoning_tokens: 12 } };
    await writeFile(file, lines(typed(1), { ...typed(2), type: undefined }, { type: "turn.completed", model, timestamp: timestamp(3), usage },
      { type: "response.completed", response: { id: "x", created_at: Date.parse(timestamp(4)) / 1000, model, usage } },
      { type: "random", model, usage, timestamp: timestamp(5) }, { type: "result", data: { usage } },
      { ...typed(6), timestamp: undefined }, { ...typed(7), timestamp: "invalid" }, { ...typed(8), usage: {} }));
    const events = await strict();
    expect(events.map(e => e.totalTokens)).toEqual([120, 120, 120, 120]);
    expect(events[3]).toMatchObject({ timestamp: timestamp(4), cachedInputTokens: 40, reasoningOutputTokens: 12 });
    expect(fromCodexEvents(events)[3]).toMatchObject({ inputTokens: 60, cacheReadTokens: 40, outputTokens: 20 });
    expect((await preview()).coverage.codex).toMatchObject({ headless: 4, invalidUsage: 3, unsupportedUsage: 1 });
  });

  it.each([true, false])("counts a response and a paired snapshot once across a restart, result first = %s", async first => {
    const file = path.join(dir, "headless.jsonl");
    const pair = [{ ...typed(1), response_id: "one" }, count(2, 100, 100, "one")];
    if (!first) pair.reverse();
    await writeFile(file, lines(pair[0]));
    expect(await ingest()).toMatchObject({ inserted: 1 });
    const [stored] = await history();
    await appendFile(file, lines(pair[1], count(3, 100, 200, "two")));
    expect(await ingest()).toMatchObject({ inserted: 1, updated: 0 });
    expect(await history()).toContainEqual(stored);
    expect(await volumes()).toEqual([100, 100]);
  });

  it.each([1, 2])("filters linked copies at hour %i but keeps two independent equal requests", async time => {
    await writeFile(path.join(dir, "a.jsonl"), lines(meta("child", "parent"), count(time), count(3, 40, 140)));
    await writeFile(path.join(archive, "z.jsonl.zst"), encode(lines(meta("parent"), count(1))));
    await writeFile(path.join(dir, "other.jsonl"), lines(meta("other"), count(1)));
    expect((await strict()).map(e => e.inputTokens).sort()).toEqual([100, 100, 40]);
    expect(await ingest()).toMatchObject({ inserted: 3, errors: [] });
    expect(await volumes()).toEqual([40, 100, 100]);
    expect(await ingest()).toMatchObject({ changed: 0, inserted: 0, updated: 0 });
    expect((await preview()).coverage.codex.inherited).toBe(1);
  });

  it("matches an inherited tail after compaction and leaves conflicting response identities intact", async () => {
    await writeFile(path.join(dir, "parent.jsonl"), lines(meta("parent"), count(1), count(2, 300, 400, "response")));
    await writeFile(path.join(dir, "suffix.jsonl"), lines(meta("suffix", "parent"), count(3, 300, 400, "response"), count(4, 50, 450)));
    await writeFile(path.join(dir, "conflict.jsonl"), lines(meta("conflict", "parent"), count(3, 300, 400, "other")));
    expect((await strict()).map(e => e.inputTokens).sort((a,b) => a-b)).toEqual([50, 100, 300, 300]);
    expect((await preview()).coverage.codex.uncertainForks).toBe(1);
  });

  it("retains unresolved child work when a parent is missing, then avoids charging for the later original", async () => {
    const child = path.join(dir, "child.jsonl"), parent = path.join(dir, "parent.jsonl");
    await writeFile(child, lines(meta("child", "parent"), count(2), count(3, 40, 140)));
    await ingest();
    expect(await volumes()).toEqual([40, 100]);
    expect((await preview()).coverage.codex.missingParents).toBe(1);
    const before = await history();
    await writeFile(parent, lines(meta("parent"), count(1)));
    await ingest();
    expect(await history()).toEqual(before);
    await appendFile(parent, lines(count(4, 60, 160)));
    await ingest();
    expect(await volumes()).toEqual([40, 60, 100]);
    expect(await ingest()).toMatchObject({ changed: 0, inserted: 0, updated: 0 });
  });

  it("remembers a verified copy if the parent is deleted before a child grows or moves to the archive", async () => {
    const child = path.join(dir, "child.jsonl"), parent = path.join(dir, "parent.jsonl");
    await writeFile(parent, lines(meta("parent"), count(1)));
    await ingest();
    await writeFile(child, lines(meta("child", "parent"), count(2), count(3, 40, 140)));
    await ingest();
    expect(await volumes()).toEqual([40, 100]);
    await rename(parent, path.join(root, "gone"));
    await appendFile(child, lines(count(4, 60, 200)));
    await ingest();
    expect(await volumes()).toEqual([40, 60, 100]);
    await rename(child, path.join(archive, "child.jsonl"));
    await ingest();
    expect(await volumes()).toEqual([40, 60, 100]);
  });

  it("does not link equal records across distinct homes or across a mismatched session header", async () => {
    const other = path.join(root, "other", "sessions");
    await mkdir(other, { recursive: true });
    await writeFile(path.join(other, "parent.jsonl"), lines(meta("parent"), count(1)));
    await writeFile(path.join(dir, "parent.jsonl"), lines(meta("different"), count(1)));
    await writeFile(path.join(dir, "child.jsonl"), lines(meta("child", "parent"), count(1)));
    const refs = await listCodexSourceFilesStrict([other, dir]);
    expect(await readCodexTokensFromFilesStrict(refs)).toHaveLength(3);
  });

  it("falls back to a valid creation timestamp and model name when optional fields are malformed", async () => {
    await writeFile(path.join(dir, "typed.jsonl"), lines({ ...typed(1), timestamp: false, created_at: timestamp(4), model: {}, model_name: model }));
    expect(await strict()).toMatchObject([{ timestamp: timestamp(4), model, totalTokens: 120 }]);
  });
});

describe("read-only history", () => {
  const request = (hour: number, sessionId: string, requestId = "original-request") => ({
    type: "assistant", requestId, sessionId, timestamp: timestamp(hour), costUSD: 0.25,
    message: { id: "shared-message", model: "claude-sonnet-4", usage: { input_tokens: 100, output_tokens: 20 } },
  });

  it.each(["import", "missing", "damaged", "delayed", "previous index"])(
    "rebuilds Claude ownership from protected history after %s without rewriting it", async mode => {
      const source = path.join(projects, "z-original.jsonl");
      const copy = path.join(projects, "a-copy.jsonl");
      const index = path.join(usageDir, "ingest-state.json");
      const partition = path.join(usageDir, "events", "2026-12.jsonl");
      await writeFile(source, lines(request(1, "original")));
      await ingest(true);
      const bytes = await readFile(partition, "utf8");
      if (mode === "missing") await rm(index);
      else if (mode === "damaged") await writeFile(index, "{");
      else if (mode === "previous index") {
        const state = JSON.parse(await readFile(index, "utf8"));
        state.schemaVersion = 1;
        state.protectedThrough.claude = Date.parse(timestamp(1));
        for (const key of Object.keys(state.sources)) {
          delete state.sources[key].claudeClaims;
          state.sources[key].eventIds = [];
        }
        await writeFile(index, JSON.stringify(state));
      } else await writeFile(index, JSON.stringify({ schemaVersion: 2, sources: {} }));
      if (mode === "delayed") {
        await ingest(true);
        await rm(source);
      }
      await writeFile(copy, lines(request(2, "mirror")));
      expect(await ingest(true)).toMatchObject({ inserted: 0, updated: 0, errors: [] });
      expect(await readFile(partition, "utf8")).toEqual(bytes);
      expect(await history()).toMatchObject([{ inputTokens: 100, outputTokens: 20, costUSD: 0.25 }]);
      expect(await readFile(index, "utf8")).not.toContain("original-request");
      await appendFile(copy, lines(request(3, "mirror", "independent")));
      expect(await ingest(true)).toMatchObject({ inserted: 1, updated: 0, errors: [] });
      expect(await ingest(true)).toMatchObject({ inserted: 0, updated: 0, errors: [] });
      expect(await history()).toHaveLength(2);
    });

  it("does not claim a protected log entry absent from the store", async () => {
    await writeFile(path.join(projects, "existing.jsonl"), lines(request(2, "existing", "different")));
    await ingest(true);
    await rm(path.join(usageDir, "ingest-state.json"));
    await writeFile(path.join(projects, "gap.jsonl"), lines(request(1, "missing")));
    await writeFile(path.join(projects, "copy.jsonl"), lines(request(3, "copy")));
    expect(await ingest(true)).toMatchObject({ inserted: 1, errors: [] });
    expect(await history()).toHaveLength(2);
  });

  it("refuses a future index instead of quarantining and rebuilding it", async () => {
    const index = path.join(usageDir, "ingest-state.json");
    const future = JSON.stringify({ schemaVersion: 999, sources: {} });
    await writeFile(index, future);
    await expect(ingest(true)).rejects.toThrow(/unsupported.*version/i);
    expect(await readFile(index, "utf8")).toBe(future);
    expect((await readdir(usageDir)).some(name => name.includes(".corrupt."))).toBe(false);
  });

  it("protects the full pre-upgrade history even when an older boundary already exists", async () => {
    const file = path.join(dir, "current.jsonl");
    await writeFile(file, lines(typed(2)));
    await ingest();
    const [existing] = await history();
    const entryFile = path.join(usageDir, "events", "2026-12.jsonl");
    const stateFile = path.join(usageDir, "ingest-state.json");
    // Simulate an older installation where even events after the first boundary had no project identity.
    expect(existing).toBeDefined();
    const { modelOrigin: _origin, ...old } = existing;
    const bytes = lines(old);
    await writeFile(entryFile, bytes);
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    state.protectedThrough = { claude: -1, codex: Date.parse(timestamp(1)) };
    await writeFile(stateFile, JSON.stringify(state));
    const cwd = { type: "turn_context", payload: { cwd: "C:/A/api" } };
    await writeFile(file, lines(cwd, typed(2, 500)));
    expect(await ingest(true)).toMatchObject({ updated: 0, inserted: 0, errors: [] });
    expect(await readFile(entryFile, "utf8")).toBe(bytes);
    await appendFile(file, lines(typed(3, 250)));
    expect(await ingest(true)).toMatchObject({ updated: 0, inserted: 1, errors: [] });
    expect(await history()).toEqual([old, expect.objectContaining({ inputTokens: 250, projectId: expect.stringMatching(/^[a-f0-9]{64}$/) })]);
    expect((await readFile(entryFile, "utf8")).startsWith(bytes)).toBe(true);
    expect(await ingest(true)).toMatchObject({ changed: 0, updated: 0, inserted: 0, errors: [] });
  });

  it("skips unchanged old archives during ingestion and checks them in an explicit review", async () => {
    const file = path.join(dir, "current.jsonl");
    const compressed = path.join(archive, "older.jsonl.zst");
    await writeFile(file, lines(typed(3)));
    await ingest();
    await writeFile(compressed, "not a valid frame");
    const pass = (changed: number) => ingestPortableUsage({
      store: new PortableUsageStore(usageDir), ...inputs(), protectExistingHistory: true,
      statSource: async name => {
        const info = await stat(name, { bigint: true });
        const time = (BigInt(Date.parse(timestamp(changed))) * 1_000_000n).toString();
        return { isFile: true, size: String(info.size),
          mtimeNs: name === compressed ? "1" : String(info.mtimeNs),
          ctimeNs: name === compressed ? time : String(info.ctimeNs) };
      },
    });
    expect(await pass(1)).toMatchObject({ scanned: 2, changed: 0, errors: [] });
    expect(await pass(1)).toMatchObject({ changed: 0, errors: [] });
    expect((await preview()).coverage.codex).toMatchObject({ compressed: 1, unreadable: 1 });
    await writeFile(compressed, encode(lines(typed(1, 200), typed(5, 600))));
    expect(await pass(6)).toMatchObject({ changed: 1, inserted: 1, errors: [] });
    expect(await volumes()).toEqual([100, 600]);
  });

  it.each(["snapshot", "journal"])("preserves the original compaction despite a later replay (%s)", async mode => {
    const file = path.join(dir, "compact.jsonl");
    const records = (hour: number) => lines({
      timestamp: timestamp(hour), type: "token_usage_record", payload: {
        response_id: "compact", model, usage: { input_tokens: 300, cached_input_tokens: 200, output_tokens: 30 },
      },
    }, { type: "compacted", payload: { compaction_response_id: "compact" } });
    await writeFile(file, records(1));
    await ingest();
    const before = await history();
    expect(before).toHaveLength(1);
    await ingest(true);
    await writeFile(path.join(dir, "replay.jsonl"), records(4));
    const result = await ingestPortableUsage({
      store: new PortableUsageStore(usageDir), ...inputs(), protectExistingHistory: true,
      journalMinSnapshotBytes: mode === "journal" ? 0 : 1_000_000, journalMaxSnapshotShare: 20,
    });
    expect(result).toMatchObject({ inserted: 0, updated: 0, existing: 1, errors: [] });
    expect(await history()).toEqual(before);
    expect((await readdir(usageDir)).some(name => name.includes("journal"))).toBe(mode === "journal");
  });

  it("leaves stored missing prices alone while pricing new entries", async () => {
    const file = path.join(dir, "current.jsonl");
    await writeFile(file, lines(typed(1)));
    await ingest();
    const [before] = await history();
    await appendFile(file, lines(typed(2, 200)));
    const attempts: string[] = [];
    await ingestPortableUsage({
      store: new PortableUsageStore(usageDir), ...inputs(), protectExistingHistory: true,
      enrichCosts: async events => events.map(event => {
        attempts.push(event.occurredAt);
        return { ...event, costUSD: 1, pricingVersion: "recorded" };
      }),
    });
    expect(attempts).toEqual([timestamp(2)]);
    expect(await history()).toEqual([before, expect.objectContaining({ costUSD: 1 })]);
  });

  it("keeps historical gaps distinct from earlier archives and live events", async () => {
    await writeFile(path.join(dir, "original.jsonl"), lines(typed(2), typed(4)));
    await ingest();
    await writeFile(path.join(archive, "additional.jsonl.zst"), encode(lines(typed(1), typed(3), typed(5))));
    const result = await preview();
    const counts = result.totals.codex;
    expect(counts).toMatchObject({ beforeHistory: 1, withinHistory: 1, withinCompressed: 1, withinTokens: 120,
      beyondHistory: 1, noHistory: 0, missing: 3, missingCompressed: 3, matched: 2 });
    expect(counts.stored).toBe(counts.matched + counts.differentUsage + counts.possibleDuplicates + counts.unavailable + counts.ambiguous);
    expect(counts.reconstructed).toBe(counts.matched + counts.differentUsage + counts.missing);
    expect(result.months).toEqual([{ provider: "codex", period: "2026-12", ...counts }]);
  });

  it("protects the pre-upgrade boundary without blocking new usage, even after restart", async () => {
    const file = path.join(dir, "existing.jsonl");
    await writeFile(file, lines(typed(3)));
    expect(await ingest()).toMatchObject({ inserted: 1, errors: [] });
    const partition = path.join(usageDir, "events", "2026-12.jsonl");
    const before = await readFile(partition, "utf8");
    const modified = (await stat(partition)).mtimeMs;
    await writeFile(file, lines(typed(3, 400)));
    const compressed = path.join(archive, "older.jsonl.zst");
    await writeFile(compressed, encode(lines(typed(1, 700))));
    expect(await ingest(true)).toMatchObject({ inserted: 0, updated: 0 });
    expect(await readFile(partition, "utf8")).toEqual(before);
    expect((await stat(partition)).mtimeMs).toBe(modified);
    await appendFile(file, lines(typed(4, 900)));
    expect(await ingest(true)).toMatchObject({ inserted: 1, updated: 0 });
    expect(await volumes()).toEqual([100, 900]);
    await writeFile(compressed, encode(lines(typed(1, 800), typed(2, 100))));
    expect(await ingest(true)).toMatchObject({ inserted: 0, updated: 0 });
    expect(await volumes()).toEqual([100, 900]);
    expect(await preview()).toMatchObject({ totals: { codex: { matched: 1, differentUsage: 1, missing: 2, missingCompressed: 2 } } });
  });

  it("keeps malformed complete lines, partial tails, prices and unavailable originals distinct", async () => {
    const file = path.join(dir, "private-project.jsonl");
    await writeFile(file, lines(typed(1), typed(2)));
    expect(await ingest()).toMatchObject({ inserted: 2, errors: [] });
    await writeFile(file, "bad\n" + lines(typed(2), typed(3, 400)) + '{"unfinished":');
    const original = await readFile(file);
    const existing = await history();
    const list = await readdir(usageDir);
    const result = await preview();
    expect(result.coverage.codex).toMatchObject({ invalidJson: 1, unfinishedLine: 1, unreadable: 0 });
    expect(result.totals.codex).toMatchObject({ stored: 2, reconstructed: 2, matched: 1, missing: 1, missingTokens: 420,
      unavailable: 1, storedUnpriced: 2, missingPriced: 1, missingHeadless: 1, beyondHistory: 1, withinHistory: 0 });
    expect(JSON.stringify(result)).not.toContain("private-project");
    for (const row of existing) {
      expect(JSON.stringify(result)).not.toContain(row.id);
      expect(JSON.stringify(result)).not.toContain(row.sessionKey);
    }
    expect(await readdir(usageDir)).toEqual(list);
    expect(await readFile(file)).toEqual(original);
    expect(await history()).toEqual(existing);
  });

  it("does not recover pending transactions or delete temporary files", async () => {
    const marker = path.join(usageDir, "pending-store-transaction.json");
    await writeFile(marker, "untouched");
    await expect(preview()).rejects.toThrow("Pending transaction");
    expect(await readFile(marker, "utf8")).toBe("untouched");
  });
});

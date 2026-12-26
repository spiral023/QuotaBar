import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { previewDuplicates } from "../src/portable/duplicatePreview";
import { fromCodexEvents } from "../src/portable/eventAdapters";

describe("read-only duplicate preview", () => {
  let root: string, dir: string, partition: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "qb-preview-"));
    dir = path.join(root, "sessions");
    partition = path.join(root, "events", "2026-03.jsonl");
    await mkdir(dir);
    await mkdir(path.dirname(partition));
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  const time = (n: number) => new Date(Date.UTC(2026, 2, 1, 0, n)).toISOString();
  const event = (n: number) => fromCodexEvents([{
    session: "private-name", model: "fixture", directory: ".", isFallback: false, timestamp: time(n),
    inputTokens: 10, cachedInputTokens: 4, outputTokens: 5, totalTokens: 15, reasoningOutputTokens: 2, costUSD: 0.25,
  }])[0];
  const count = (n: number, turns: number) => JSON.stringify({
    timestamp: time(n), type: "event_msg", payload: { type: "token_count", info: { model: "fixture",
      total_token_usage: { input_tokens: 10 * turns, output_tokens: 5 * turns },
      last_token_usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 5, reasoning_output_tokens: 2 },
    } },
  });
  const preview = () => previewDuplicates(root, [dir]);

  it("only counts stored replays with a retained original and never exposes raw identifiers", async () => {
    const source = path.join(dir, "private-name.jsonl");
    const logs = [count(1, 1), count(2, 1), count(3, 2), count(4, 2)].join("\n");
    const rows = [event(1), event(2), event(3), { ...event(4), outputTokens: 100 }].map(e => JSON.stringify(e)).join("\n");
    await writeFile(source, logs);
    await writeFile(partition, rows);
    const result = await preview();
    expect(result).toMatchObject({ repeatedRecords: 2, candidates: 1, byMonth: {
      "2026-03": { rows: 1, tokens: 15, knownUSD: 0.25, unpriced: 0 },
    } });
    for (const secret of ["private-name", event(2).id, event(2).sessionKey]) expect(JSON.stringify(result)).not.toContain(secret);
    expect(await readFile(source, "utf8")).toBe(logs);
    expect(await readFile(partition, "utf8")).toBe(rows);
    expect((await readdir(root)).sort()).toEqual(["events", "sessions"]);
  });

  it("excludes missing originals, ID collisions, events with the same timestamp and ambiguous copies", async () => {
    const file = path.join(dir, "private-name.jsonl");
    const logs = [count(1, 1), count(2, 1)].join("\n");
    await writeFile(file, logs);
    await writeFile(partition, JSON.stringify(event(2)));
    expect((await preview()).candidates).toBe(0);
    const both = [event(1), event(2)].map(e => JSON.stringify(e)).join("\n");
    await writeFile(partition, both + "\n" + JSON.stringify(event(2)));
    expect(await preview()).toMatchObject({ repeatedIds: 1, candidates: 0 });
    await writeFile(partition, both);
    await writeFile(file, logs + "\n" + count(2, 2));
    expect((await preview()).candidates).toBe(0);
    await writeFile(file, logs);
    await mkdir(path.join(dir, "other"));
    await writeFile(path.join(dir, "other", "private-name.jsonl"), logs);
    expect(await preview()).toMatchObject({ skippedFiles: 2, candidates: 0 });
  });

  it("never attempts to repair a pending transaction", async () => {
    const marker = path.join(root, "pending-store-transaction.json");
    await writeFile(marker, "untouched");
    await expect(preview()).rejects.toThrow("Pending transaction");
    expect(await readFile(marker, "utf8")).toBe("untouched");
  });
});

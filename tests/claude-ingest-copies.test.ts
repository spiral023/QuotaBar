import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, readFile, readdir, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ingestPortableUsage } from "../src/portable/ingestion";
import { PortableUsageStore } from "../src/portable/usageStore";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function setup() {
  const home = await mkdtemp(path.join(os.tmpdir(), "qb-claude-copy-"));
  roots.push(home);
  const projects = path.join(home, "projects");
  const directory = path.join(home, "usage");
  await mkdir(projects);
  const source = (name: string) => path.join(projects, name + ".jsonl");
  const write = (name: string, ...rows: unknown[]) => writeFile(source(name), rows.map(x => JSON.stringify(x)).join("\n"));
  const run = async (options: Partial<Parameters<typeof ingestPortableUsage>[0]> = {}) => {
    const store = new PortableUsageStore(directory);
    const imported = await ingestPortableUsage({
      store, claudeProjectsDirs: [projects], codexRefs: [], journalMinSnapshotBytes: 1, journalMaxSnapshotShare: 20,
      ...options,
    });
    expect(imported.errors).toEqual([]);
    return { rows: await store.read(), imported };
  };
  return { write, run, source, directory };
}

function row(sessionId: string, id: string, requestId: string, output: number, at: string, isSidechain = false) {
  return {
    sessionId, requestId, timestamp: at, costUSD: output / 10, isSidechain,
    message: { id, model: "claude-sonnet-4-5", usage: { input_tokens: 1, output_tokens: output } },
  };
}

const day1 = "2026-01-01T23:00:00Z";
const day2 = "2026-01-02T01:00:00Z";
const day3 = "2026-01-03T01:00:00Z";
const main = row("session-original", "message-one", "request-one", 20, day1);
const copy = { ...main, sessionId: "session-copy" };
const side = row("session-original", "message-one", "request-side", 50000, day2, true);
const other = row("session-copy", "message-two", "request-two", 30, day2);

describe("Claude copies in the portable importer", () => {
  it("does not claim an ambiguous base ID for either of two unmatched requests after transfer", async () => {
    const { run, write, directory } = await setup();
    await write("one", main);
    await run();
    const second = row("session-original", "message-one", "request-two", 30, day1);
    await write("one", second, main);
    await writeFile(path.join(directory, "ingest-state.json"), JSON.stringify({ schemaVersion: 2, sources: {} }));
    await write("two", { ...second, sessionId: "session-copy", timestamp: day2 });
    const rebuilt = await run({ protectExistingHistory: true });
    expect(rebuilt.rows.map(e => e.outputTokens)).toEqual([20, 30]);
  });

  it("restores both owners after a newly preceding call and a transfer", async () => {
    const { run, write, directory } = await setup();
    await write("one", main);
    await run();
    const before = row("session-original", "message-one", "request-a", 30, day1);
    await write("one", before, main);
    const original = (await run()).rows;
    expect(original).toHaveLength(2);
    await writeFile(path.join(directory, "ingest-state.json"), JSON.stringify({ schemaVersion: 2, sources: {} }));
    await write("two", { ...copy, timestamp: day2 }, { ...before, sessionId: "session-copy", timestamp: day2 });
    const rebuilt = await run({ protectExistingHistory: true });
    expect(rebuilt.rows).toEqual(original);
  });

  it("preserves the first owner's ID when a new request sorts before it", async () => {
    const { run, write } = await setup();
    await write("one", main);
    const [existing] = (await run()).rows;
    const before = row("session-original", "message-one", "request-a", 30, day1);
    const updated = row("session-original", "message-one", "request-one", 400, day1);
    await write("one", before, main, updated);
    const current = (await run()).rows;
    expect(current).toHaveLength(2);
    expect(current.find(e => e.id === existing.id)?.outputTokens).toBe(400);
    expect(current.find(e => e.id !== existing.id)?.outputTokens).toBe(30);
    await write("one", updated, before);
    expect((await run()).rows).toEqual(current);
  });

  it.each([false, true])("updates colliding requests after reordering (reverse=%s)", async reverse => {
    const { run, write } = await setup();
    const second = row("session-original", "message-one", "request-two", 30, day1);
    await write("one", main, second);
    const first = (await run()).rows;
    expect(first).toHaveLength(2);
    const updated = row("session-original", "message-one", "request-one", 400, day1);
    await write("one", ...(reverse ? [second, main] : [main, second]), updated);
    const current = (await run()).rows;
    expect(current).toHaveLength(2);
    for (const previous of first) {
      const expected = previous.outputTokens === 20 ? 400 : 30;
      expect(current.find(e => e.id === previous.id)).toMatchObject({ outputTokens: expected, costUSD: expected / 10 });
    }
    expect((await run()).rows).toEqual(current);
  });

  it("keeps distinct requests sharing the same session, message ID and instant across files", async () => {
    const { run, write, source } = await setup();
    const concurrent = row("session-original", "message-one", "request-two", 30, day1);
    await write("first", main);
    const original = (await run()).rows[0];
    await write("second", concurrent);
    const both = (await run()).rows;
    expect(both.map(e => e.outputTokens).sort()).toEqual([20, 30]);
    expect(both.find(e => e.id === original.id)?.outputTokens).toBe(20);
    await unlink(source("first"));
    await write("second", concurrent, { ...concurrent, timestamp: day2, message: {
      ...concurrent.message, usage: { input_tokens: 1, output_tokens: 40 },
    } });
    const grown = (await run()).rows;
    expect(grown.map(e => e.outputTokens).sort()).toEqual([20, 40]);
    expect(grown.map(e => e.id).sort()).toEqual(both.map(e => e.id).sort());
  });

  it("remembers the owner while its price is pending and retries only the accepted usage", async () => {
    const { run, write } = await setup();
    const options = {
      costRetryIntervalMs: 3600000,
      enrichCosts: async (events: readonly import("../src/portable/types").PortableUsageEvent[]) => [...events],
    };
    await write("main", { ...main, costUSD: undefined });
    const first = await run(options);
    await write("copy", { ...copy, costUSD: undefined });
    const second = await run(options);
    expect(second.rows).toHaveLength(1);
    const recovered = await run({
      costRetryIntervalMs: 0,
      enrichCosts: async events => events.map(event => ({
        ...event, costUSD: 1, inputCostUSD: 0, outputCostUSD: 1, cacheReadCostUSD: 0,
        cacheCreationCostUSD: 0, pricingVersion: "fixture",
      })),
    });
    expect(recovered.rows).toMatchObject([{ id: first.rows[0].id, costUSD: 1 }]);
    expect((await run(options)).imported.changed).toBe(0);
  });

  it("selects the primary and the independent response before committing the first import", async () => {
    const { run, write } = await setup();
    await write("a-side", side);
    await write("b-copy", copy, other);
    await write("c-main", main);
    const { rows } = await run();
    expect(rows.map(x => x.outputTokens)).toEqual([20, 30]);
    expect((await run()).imported.changed).toBe(0);
  });

  it("recognizes copies arriving on later passes and keeps independently growing sessions", async () => {
    const { run, write, directory, source } = await setup();
    await write("main", main);
    const first = await run();
    await write("copy", copy, other);
    expect((await run()).rows).toHaveLength(2);
    await write("side", side);
    expect((await run()).rows).toHaveLength(2);
    await write("main", main, row("session-original", "message-one", "request-one", 55, day2));
    expect((await run()).rows).toMatchObject([{ id: first.rows[0].id, outputTokens: 55 }, { outputTokens: 30 }]);
    await unlink(source("main"));
    await write("copy", copy, other, row("session-copy", "message-one", "request-three", 60, day3));
    expect((await run()).rows.map(x => x.outputTokens)).toEqual([55, 30, 60]);
    for (const file of (await readdir(directory)).filter(x => x.startsWith("ingest-state"))) {
      expect(await readFile(path.join(directory, file), "utf8")).not.toMatch(/message-one|request-one|session-original/);
    }
  });

  it("keeps an independent request that reuses a message ID on another date", async () => {
    const { run, write } = await setup();
    await write("first", main);
    await write("second", { ...main, requestId: "new", timestamp: day2 });
    expect((await run()).rows).toHaveLength(2);
  });
});

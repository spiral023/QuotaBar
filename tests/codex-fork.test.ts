import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { readCodexTokensFromFilesStrict } from "../src/pricing/codex-log-reader";
import { fromCodexEvents, toCodexEvents } from "../src/portable/eventAdapters";
import { codexBreakdown } from "../src/pricing/codex-pricing";
import { sumBreakdown } from "../src/pricing/cost-calculator";

const timestamp = "2026-11-01T09:42:09.000Z";
const meta = (id = "child", parent = "parent") => ({
  type: "session_meta", payload: { id, source: { subagent: { thread_spawn: { parent_thread_id: parent } } } },
});
const setting = (thread_id?: string) => ({
  type: "event_msg", payload: { type: "thread_settings_applied", thread_id },
});
const response = (thread_id: string, response_id: string) => ({
  type: "token_usage_record", payload: { thread_id, response_id },
});
function count(input: number, cumulative: number) {
  return { timestamp, type: "event_msg", payload: { type: "token_count", info: {
    last_token_usage: { input_tokens: input, output_tokens: 100 },
    total_token_usage: { input_tokens: cumulative, output_tokens: 100 },
  } } };
}

async function parse(lines: unknown[], session = "child") {
  return readCodexTokensFromFilesStrict([{ file: session + ".jsonl", baseDir: "." }], undefined, {
    createReadStream: () => Readable.from(lines.map(line => JSON.stringify(line) + "\n")),
  });
}

describe("Codex fork ownership", () => {
  // a1cd440 and 09de7ec: insert replays into a sequence with known deltas.
  it("preserves each real turn under arbitrary repeats and equivalent cumulative encodings", async () => {
    for (let seed = 0; seed < 64; seed++) {
      const lines: unknown[] = [];
      const expected: number[] = [];
      let total = 0;
      for (let i = 0; i < 6; i++) {
        const input = 1 + (seed * 31 + i * 7) % 500;
        total += input;
        expected.push(input);
        const cumulative = { input_tokens: total };
        const info = { total_token_usage: cumulative,
          ...(seed & (1 << i) ? { last_token_usage: { input_tokens: input } } : {}) };
        lines.push({ timestamp, type: "event_msg", payload: { type: "token_count", info } });
        for (let n = 0; n < (seed + i) % 4; n++) {
          lines.push({ timestamp, type: "event_msg", payload: { type: "token_count", info: {
            total_token_usage: cumulative, last_token_usage: { input_tokens: 999 },
          } } });
        }
      }
      const entries = await parse(lines);
      expect(entries.map(e => e.inputTokens), "seed " + seed).toEqual(expected);
      expect(new Set(fromCodexEvents(entries).map(e => e.id)).size).toBe(expected.length);
    }
  });

  it("conserves tokens and uniform-rate cost across cache and reasoning partitions", async () => {
    const pricing = { input_cost_per_token: 1, output_cost_per_token: 1 };
    for (const input of [0, 1, 13, 199999, 200000, 200001]) {
      for (const read of [0, Math.floor(input / 2), input, input + 1]) {
        for (const write of [0, 1, input, input + 1]) {
          const last = { input_tokens: input, output_tokens: 15, reasoning_output_tokens: 12,
            cached_input_tokens: read, cache_write_input_tokens: write };
          const events = await parse([{ timestamp, type: "event_msg", payload: {
            type: "token_count", info: { last_token_usage: last },
          } }]);
          const [event] = fromCodexEvents(events);
          const label = JSON.stringify({ input, read, write });
          expect(event.inputTokens + event.cacheCreationTokens + event.cacheReadTokens, label).toBe(input);
          expect(toCodexEvents([event])[0].totalTokens, label).toBe(input + 15);
          expect(sumBreakdown(codexBreakdown(event, pricing, "standard")!), label).toBe(input + 15);
        }
      }
    }
  });

  it("recognizes both cache field spellings and keeps reasoning inside output", async () => {
    const result = await parse([{ timestamp, type: "event_msg", payload: { type: "token_count", info: {
      last_token_usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 30,
        output_tokens: 20, reasoning_tokens: 15 },
    } } }]);
    expect(result).toMatchObject([{ totalTokens: 120, reasoningOutputTokens: 15 }]);
    expect(fromCodexEvents(result)).toMatchObject([
      { inputTokens: 20, cacheReadTokens: 50, cacheCreationTokens: 30, outputTokens: 20 },
    ]);
  });

  it("isolates a malformed date without shifting its cumulative usage to a later day", async () => {
    const cumulative = (timestamp: string, input: number) => ({
      timestamp, type: "event_msg", payload: { type: "token_count", info: {
        total_token_usage: { input_tokens: input, output_tokens: 0 },
      } },
    });
    const result = await parse([
      cumulative("2026-02-28T23:59:58Z", 5),
      cumulative("2026-02-29T23:59:59Z", 105),
      cumulative("2026-03-01T00:00:01Z", 112),
    ]);
    expect(result.map(event => event.inputTokens)).toEqual([5, 7]);
    expect(fromCodexEvents(result).map(event => event.inputTokens)).toEqual([5, 7]);
  });

  it("keeps both equal requests at the fork instant and uses the inherited cumulative baseline", async () => {
    const children = await Promise.all(["a", "b"].map(child => parse([
      meta(child), setting("parent"), count(999900, 999900),
      response(child, child + "-1"), count(10000, 1009900),
      response(child, child + "-2"), count(10000, 1019900),
    ], child)));
    const usage = children.flat();
    expect(usage.map(e => e.totalTokens)).toEqual([10100, 10100, 10100, 10100]);
    expect(new Set(fromCodexEvents(usage).map(e => e.id)).size).toBe(4);
  });

  it("uses the last inherited total to compute an own delta when the last usage is missing", async () => {
    const result = await parse([
      { type: "session_meta", payload: { id: "child", forked_from_id: "parent" } },
      setting("parent"), count(200, 200), setting("child"),
      { type: "event_msg", timestamp, payload: { type: "token_count", info: {
        total_token_usage: { input_tokens: 225, output_tokens: 103 },
      } } },
    ]);
    expect(result).toMatchObject([{ inputTokens: 25, outputTokens: 3, totalTokens: 28 }]);
  });

  it("preserves old event identities for own turns even when earlier turns have the same timestamp", async () => {
    const lines = [setting("parent"), count(5, 5), setting("child"), count(10, 15)];
    const original = fromCodexEvents(await parse(lines));
    const own = fromCodexEvents(await parse([meta(), ...lines]));
    expect(own).toEqual(original.slice(1));
  });

  it("preserves pre-upgrade work and only ignores the proven copied interval", async () => {
    const result = await parse([
      meta(), count(1, 1), setting("parent"), count(2, 3), setting(), count(3, 6),
      setting("child"), count(4, 10), setting("parent"), count(5, 15),
    ]);
    expect(result.map(e => e.inputTokens)).toEqual([1, 4, 5]);
  });

  it("keeps ambiguous history without a valid fork, foreign marker and own boundary", async () => {
    for (const lines of [
      [meta(), setting("parent"), count(10, 10)],
      [meta("child", "child"), setting("parent"), count(10, 10), setting("child")],
      [meta(), setting(" "), count(10, 10), setting("child")],
      [meta(), setting("child"), count(10, 10)],
      [meta(""), setting("parent"), count(10, 10), setting("")],
      [setting("parent"), count(10, 10), setting("child")],
    ]) expect(await parse(lines)).toHaveLength(1);
  });

  it("accepts epoch milliseconds and ignores unrelated JSON values", async () => {
    const result = await parse([null, "partial", { ...count(9, 9), timestamp: Date.parse(timestamp) }]);
    expect(result).toMatchObject([{ timestamp, totalTokens: 109 }]);
  });
});

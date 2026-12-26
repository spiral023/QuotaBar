import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { readCodexTokensFromFilesStrict } from "../src/pricing/codex-log-reader";
import { fromCodexEvents } from "../src/portable/eventAdapters";

const timestamp = "2026-09-01T00:00:02Z";
const usage = { input_tokens: 300, cached_input_tokens: 200, output_tokens: 30 };
const context = { type: "turn_context", payload: { model: "gpt-5.5" } };
const record = { timestamp, type: "token_usage_record", payload: { response_id: "compact", usage } };
const marker = { type: "compacted", payload: { compaction_response_id: "compact" } };
function snapshot(input: number, output: number, cached = 0) {
  return { timestamp, type: "event_msg", payload: { type: "token_count", info: {
    total_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: cached },
  } } };
}

async function read(...files: unknown[][]) {
  const refs = files.map((_, i) => ({ file: i + ".jsonl", baseDir: "." }));
  return readCodexTokensFromFilesStrict(refs, undefined, {
    createReadStream: file => Readable.from(files[refs.findIndex(r => r.file === file)].map(e => JSON.stringify(e) + "\n")),
  });
}

describe("Codex compaction usage", () => {
  it("uses the request's model and tier, preserving the active turn and its portable identity", async () => {
    const request = { ...record, payload: { ...record.payload, model: "gpt-5.4" } };
    const tier = (service_tier: string) => ({ type: "event_msg", payload: {
      type: "thread_settings_applied", thread_settings: { service_tier },
    } });
    const turn = snapshot(50, 10);
    const events = await read([context, tier("flex"), request, tier("default"), marker, turn]);
    expect(events).toMatchObject([
      { model: "gpt-5.4", isFallback: false, speed: "flex" },
      { model: "gpt-5.5", speed: "standard" },
    ]);
    expect(fromCodexEvents(events)[1].id).toBe(fromCodexEvents(await read([context, turn]))[0].id);
  });

  it("deduplicates response IDs across rollouts and independent ingestion passes", async () => {
    const a = [context, record, marker];
    const b = [context, marker, record];
    const first = fromCodexEvents(await read(a))[0];
    const second = fromCodexEvents(await read([], b))[0];
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first.sessionKey).not.toBe(second.sessionKey);
    expect(second.id).toBe(first.id);
    expect(await read(a, b)).toHaveLength(1);
    const other = { ...record, payload: { ...record.payload, response_id: "another" } };
    const otherMarker = { type: "compacted", payload: { compaction_response_id: "another" } };
    const both = fromCodexEvents(await read(a, [context, other, otherMarker]));
    expect(new Set(both.map(e => e.id)).size).toBe(2);
  });

  it("counts a matched remote request once without advancing the normal baseline (ccusage #1821)", async () => {
    for (const pair of [[record, marker], [marker, record]]) {
      const events = await read([context, snapshot(100, 20), ...pair, marker, record, snapshot(150, 30)]);
      expect(events.map(e => e.totalTokens)).toEqual([120, 330, 60]);
      expect(events[1]).toMatchObject({ cachedInputTokens: 200, model: "gpt-5.5", isFallback: true, timestamp });
      expect(fromCodexEvents(events)[1]).toMatchObject({ inputTokens: 100, cacheReadTokens: 200, outputTokens: 30 });
    }
  });

  it("requires a matching marker, a valid timestamp and actual usage", async () => {
    const other = { type: "compacted", payload: { compaction_response_id: "other" } };
    expect(await read([record, other], [marker], [{ ...record, timestamp: "invalid" }, marker],
      [{ ...record, payload: { response_id: "compact", usage: {} } }, marker])).toEqual([]);
  });

  it("does not add a local request already covered by an advancing snapshot", async () => {
    const before = snapshot(100, 20);
    const after = snapshot(400, 50, 200);
    const viaThread = { ...record, payload: { ...record.payload,
      usage: { input_tokens: 90 }, thread_token_usage: after.payload.info.total_token_usage } };
    for (const local of [record, viaThread]) {
      const events = await read([context, before, local, before, after, marker, marker]);
      expect(events.map(e => e.totalTokens)).toEqual([120, 330]);
      expect(fromCodexEvents(events)).toEqual(fromCodexEvents(await read([context, before, after])));
    }
  });
});

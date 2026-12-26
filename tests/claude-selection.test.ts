import path from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { readClaudeUsageEntriesFromFilesStrict } from "../src/pricing/jsonl-reader";
import { fromClaudeEntries } from "../src/portable/eventAdapters";

const first = "2026-01-01T23:00:00Z";
const next = "2026-01-02T01:00:00Z";
function line(output: number, timestamp = first, sessionId = "s", requestId?: string) {
  return {
    sessionId, requestId, timestamp,
    message: { id: "m", model: "claude-sonnet-4-5", usage: { input_tokens: 100, output_tokens: output } },
  };
}
async function read(files: unknown[][], start?: Date) {
  const refs = files.map((_, i) => ({ file: path.join("data", "project", "session" + i, "chat.jsonl"), baseDir: "data" }));
  return readClaudeUsageEntriesFromFilesStrict(refs, start, {
    createReadStream: file => Readable.from(files[refs.findIndex(ref => ref.file === file)].map(entry => JSON.stringify(entry) + "\n")),
  });
}

describe("Claude request selection", () => {
  // f05883a: a repeated request may appear in multiple transcripts and wrappers.
  it("keeps the same usage and identity under permutations of direct, nested and sidechain copies", async () => {
    for (let mask = 0; mask < 32; mask++) {
      const direct = line(1 + mask * 37, first, "primary", "request");
      const expected = fromClaudeEntries(await read([[direct]]));
      const files: unknown[][] = [[direct]];
      for (let i = 0; i < 5; i++) {
        const copy = { ...direct, sessionId: "copy-" + i, isSidechain: i % 2 === 0 };
        const file = [copy.isSidechain ? copy : { type: "progress", data: { message: copy } }];
        if (mask & (1 << i)) files.push(file);
        else files.unshift(file);
      }
      expect(fromClaudeEntries(await read(files)), "mask " + mask).toEqual(expected);
    }
  });

  it("uses complete cache write splits only when Claude omits the total", async () => {
    const main = line(12);
    const split = { ephemeral_5m_input_tokens: 7, ephemeral_1h_input_tokens: 13 };
    const message = { type: "message", cache_creation: split };
    const advisor = { type: "advisor_message", model: "claude-opus-5", cache_creation: split };
    async function writes(extra: object) {
      const usage = { ...main.message.usage, cache_creation: split, ...extra };
      return (await read([[{ ...main, message: { ...main.message, usage } }]])).map(e => e.cacheCreationTokens);
    }
    expect(await writes({})).toEqual([20]);
    expect(await writes({ cache_creation_input_tokens: 0 })).toEqual([0]);
    expect(await writes({ iterations: [message, advisor, message] })).toEqual([40, 20]);
    expect(await writes({ iterations: [message, message, { type: "message" }] })).toEqual([20]);
    expect(await writes({ cache_creation_input_tokens: 9, iterations: [message] })).toEqual([9]);
    expect(await writes({ cache_creation: { ephemeral_5m_input_tokens: Number.MAX_SAFE_INTEGER, ephemeral_1h_input_tokens: 1 } })).toEqual([0]);
  });

  it("keeps legitimate advisor-only usage when no message iteration reports usage", async () => {
    const main = line(0);
    const advisor = { type: "advisor_message", model: "claude-opus-5", input_tokens: 11 };
    const usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, iterations: [advisor] };
    expect((await read([[{ ...main, message: { ...main.message, usage } }]])).map(e => e.inputTokens)).toEqual([0, 11]);
  });

  it("ignores compacted Claude copies with stale iterations, even without the original (ccusage #2672)", async () => {
    const main = line(50, first, "original", "r");
    const usage = { input_tokens: 4, output_tokens: 50, cache_read_input_tokens: 100, cache_creation_input_tokens: 1000 };
    const iterations = [
      { type: "message", ...usage },
      { type: "advisor_message", model: "claude-opus-5", input_tokens: 500, output_tokens: 200 },
    ];
    const original = { ...main, message: { ...main.message, usage: { ...usage, iterations } } };
    const copy = { ...main, sessionId: "continued", message: { ...main.message, usage: {
      input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
      cache_creation: { ephemeral_5m_input_tokens: 1000 }, iterations,
    } } };
    for (const replay of [copy, { type: "progress", data: { message: copy } }]) {
      expect(await read([[replay]])).toEqual([]);
      for (const files of [[[original], [replay]], [[replay], [original]]]) {
        expect(await read(files)).toMatchObject([
          { inputTokens: 4, outputTokens: 50, cacheReadTokens: 100, cacheCreationTokens: 1000 },
          { inputTokens: 500, outputTokens: 200 },
        ]);
      }
    }
  });

  it("ignores invalid dates without displacing a valid request or dropping the file", async () => {
    const result = await read([[
      line(30, first, "s", "request"),
      line(500, "2026-02-30T12:00:00Z", "s", "request"),
      line(900, "2026-01-02T03:04:05+14:30", "s", "broken-zone"),
      line(50, "2028-02-29T12:34:56.123456+01:00", "s", "later"),
    ]]);
    expect(fromClaudeEntries(result).map(e => [e.occurredAt, e.outputTokens])).toEqual([
      ["2026-01-01T23:00:00.000Z", 30],
      ["2028-02-29T11:34:56.123Z", 50],
    ]);
  });

  it("chooses the most complete snapshot before applying date bounds, independent of file order", async () => {
    const original = [line(250, first, "original", "r")];
    const copy = [line(25, next, "mirror", "r")];
    for (const files of [[original, copy], [copy, original]]) {
      expect(await read(files)).toMatchObject([{ outputTokens: 250, session: "original" }]);
      expect(await read(files, new Date("2026-01-02"))).toEqual([]);
    }
  });

  it("retains the first encounter identity when the same file grows", async () => {
    const a = line(25, first, "s", "r");
    const b = line(250, next, "s", "r");
    const [before] = fromClaudeEntries(await read([[a]]));
    const after = fromClaudeEntries(await read([[a, b]]));
    expect(after).toMatchObject([{ id: before.id, outputTokens: 250 }]);
  });

  it("preserves repeated gateway IDs in unrelated sessions or at distinct times", async () => {
    const a = line(25);
    const b = line(250, next);
    const c = line(250, first, "other");
    expect(await read([[a, b], [c]])).toHaveLength(3);
    const noSession = { ...a, sessionId: undefined };
    const separate = fromClaudeEntries(await read([[noSession], [noSession]]));
    expect(new Set(separate.map(e => e.id)).size).toBe(2);
  });

  it("recognizes linked blocks and keeps distinct requests for the same message ID", async () => {
    const a = { ...line(25), uuid: "block-1" };
    const b = { ...line(250, next), uuid: "block-2", parentUuid: "block-1" };
    expect(await read([[a, b]])).toMatchObject([{ outputTokens: 250 }]);
    const distinct = await read([[line(2, first, "s", "r1"), line(4, first, "s", "r2")]]);
    expect(new Set(fromClaudeEntries(distinct).map(e => e.id)).size).toBe(2);
  });

  it("prefers direct parent usage to a larger sidechain replay and retains new calls", async () => {
    const parent = line(30, first, "s", "original");
    const replay = { ...line(50000, next, "s", "replay"), isSidechain: true };
    const own = { ...replay, message: { ...replay.message, id: "own" } };
    expect((await read([[replay, own], [parent]])).map(e => e.outputTokens).sort((a,b) => a-b)).toEqual([30, 50000]);
  });

  it("counts advisor calls separately, without duplicating ordinary iterations or the parent cost", async () => {
    const main = line(12, first, "s", "r");
    const usage = { ...main.message.usage, iterations: [
      { type: "message", input_tokens: 100, output_tokens: 12 },
      { type: "advisor_message", model: "claude-opus-4-6", input_tokens: 20, output_tokens: 3 },
      { type: "advisor_message", model: "claude-opus-4-6", input_tokens: 20, output_tokens: 3 },
    ] };
    const direct = { ...main, costUSD: 0, message: { ...main.message, usage } };
    const wrapped = { type: "progress", sessionId: "s", data: { message: direct } };
    for (const files of [[[wrapped]], [[wrapped], [direct]]]) {
      const entries = await read(files);
      expect(entries.map(e => e.costUSD)).toEqual([0, undefined, undefined]);
      expect(entries.map(e => e.inputTokens)).toEqual([100, 20, 20]);
      expect(new Set(fromClaudeEntries(entries).map(e => e.id)).size).toBe(3);
    }
  });
});

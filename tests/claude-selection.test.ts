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

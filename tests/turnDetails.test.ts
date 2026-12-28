import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionKey } from "../src/portable/eventIdentity";
import { readTurnDetails } from "../src/reports/turnDetails";
import { generateUsageReport } from "../src/reports/reportService";
import { readUsageWithoutRecovery } from "../src/reports/readOnlyUsage";

const id = "private-thread";
const session = "rollout-2026-03-03T23-59-55-" + id;
const day = "2026-03-04";
const since = Date.parse(day + "T00:00:00.000Z");
const iso = (ms: number) => new Date(since + ms).toISOString();
const scope = { provider: "all", timezone: "UTC", since: day, until: day } as const;
const meta = { type: "session_meta", payload: { id, cwd: "C:/person/internal" } };
function usage(turn = "one", response = "resp", ms = -2000, output = 100, cumulative = output) {
  return { type: "token_usage_record", timestamp: iso(ms), payload: {
    thread_id: id, session_id: id, turn_id: turn, response_id: response, model: "gpt-5.4",
    usage: { input_tokens: 120, cached_input_tokens: 100, output_tokens: output, reasoning_output_tokens: 5 },
    turn_token_usage: { output_tokens: cumulative },
  } };
}
function complete(turn = "one", duration = 10000, ttft: unknown = 0, ms = 5000) {
  return { type: "event_msg", timestamp: iso(ms), payload: {
    type: "task_complete", turn_id: turn, duration_ms: duration, time_to_first_token_ms: ttft,
    started_at: (since + ms - duration) / 1000, error: null, last_agent_message: "private-message",
  } };
}
function tool(key: string, fields: Record<string, unknown>, start?: number, end?: number) {
  return { type: "event_msg", timestamp: iso(end ?? 2000), payload: {
    type: "item_completed", turn_id: "one", thread_id: id,
    started_at_ms: start === undefined ? undefined : since + start,
    completed_at_ms: end === undefined ? undefined : since + end,
    item: { id: key, type: "CommandExecution", command: ["private-command"], ...fields },
  } };
}
let root: string, sessions: string, archive: string, file: string;
const line = (value: unknown) => JSON.stringify(value);
function log(...entries: unknown[]) { return [meta, ...entries].map(line).join("\n") + "\n"; }
const run = () => readTurnDetails(scope, [sessions], root);
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "quotabar-turns-"));
  sessions = path.join(root, "sessions");
  archive = path.join(root, "archived_sessions");
  file = path.join(sessions, session + ".jsonl");
  await Promise.all([sessions, archive, path.join(root, "events")].map(dir => fs.mkdir(dir)));
  await fs.writeFile(path.join(root, "events", "2026-03.jsonl"), line({
    schemaVersion: 1, provider: "codex", source: "codex-log", synthetic: false, projectName: "api", projectId: "e".repeat(64),
    id: "c".repeat(64), sessionKey: sessionKey("codex", session), occurredAt: iso(-2000),
    model: "gpt-5.4", inputTokens: 20, cacheReadTokens: 100, cacheCreationTokens: 0,
    outputTokens: 100, reasoningOutputTokens: 5, costUSD: 0.43,
  }));
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

describe("completed Codex turns", () => {
  it("uses completion day while charges stay with the request, even across a time-zone boundary", async () => {
    const text = log(usage(), usage(), complete(), complete());
    await fs.writeFile(file, text);
    const result = await run();
    expect(result).toMatchObject({ samples: 1, outputTokens: 100, tokensPerSecond: 10, medianDurationMs: 10000,
      p95DurationMs: null, medianFirstTokenMs: 0, firstTokenSamples: 1, elapsedMs: 10000, rejected: 0 });
    expect(result.tools).toMatchObject({ measured: 0, calls: 0, durationMs: null, waitMs: null });
    expect(JSON.stringify(result)).not.toMatch(/private|internal|person|resp|thread_id|rollout|api|[a-f0-9]{64}/);
    expect((await readTurnDetails({ ...scope, timezone: "America/New_York" }, [sessions], root)).samples).toBe(0);
    expect((await readTurnDetails({ ...scope, projectName: "id/" + "e".repeat(64) }, [sessions], root)).samples).toBe(1);
    expect((await readTurnDetails({ ...scope, projectName: "api" }, [sessions], root)).samples).toBe(0);
    const usageEvents = await readUsageWithoutRecovery(root);
    expect((await generateUsageReport({ ...scope, source: "portable" }, { usageEvents })).totals.costUSD).toBe(0);
    expect((await generateUsageReport({ ...scope, since: "2026-03-03", source: "portable" }, { usageEvents })).totals.costUSD).toBe(0.43);
    expect(await fs.readFile(file, "utf8")).toEqual(text);
  });

  it("weights full elapsed time and separates measured first token samples from invalid or missing values", async () => {
    const foreign = usage();
    foreign.payload.thread_id = "unrelated";
    foreign.payload.usage.reasoning_output_tokens = 500;
    await fs.writeFile(file, log(usage(), foreign, complete("one", 10000, 0), usage("two", "r2", 9000, 50),
      usage("two", "r3", 10000, 50, 100), complete("two", 20000, 1000, 25000),
      usage("third", "r4", 30000, 200), complete("third", 5000, 6000, 33000),
      usage("fourth", "r5", 40000, 100), complete("fourth", 5000, null, 42000)));
    expect(await run()).toMatchObject({ samples: 4, outputTokens: 500, elapsedMs: 40000, tokensPerSecond: 12.5,
      medianDurationMs: 7500, firstTokenSamples: 2, medianFirstTokenMs: 500, p95DurationMs: null });
  });

  it("counts tool outcomes separately, merges overlapping waits and never exports tool names, results or commands", async () => {
    const command = tool("a", { exit_code: 3, status: "failed" }, -4000, 7000);
    const mcp = tool("b", { type: "McpToolCall", status: "completed", result: { isError: true, text: "private-result" },
      duration: { secs: 9, nanos: 0 }, server: "private-server" }, 0, 9000);
    const foreign = tool("x", { status: "failed" });
    foreign.payload.thread_id = "foreign";
    await fs.writeFile(file, log(usage(), command, mcp, command, foreign,
      tool("c", { status: "declined" }), tool("d", { type: "FileChange" }),
      tool("e", { type: "DynamicToolCall", success: true, duration: { secs: 0, nanos: 0 } }),
      tool("f", { type: "AgentMessage", status: "completed" }), complete("one", 20000, 0, 15000)));
    const result = await run();
    expect(result.tools).toMatchObject({ calls: 5, measured: 3, durationMs: 20000, waitMs: 13000,
      slow: 1, errors: 1, nonzeroExits: 1, declined: 1, unknown: 1, succeeded: 1 });
    expect(JSON.stringify(result)).not.toMatch(/private|internal|person|command|server|result/i);
  });

  it("uses the leaf thread and its declared shared request session without accepting copied parents", async () => {
    const own = usage();
    own.payload.session_id = "shared-session";
    const parent = usage("one", "parent-response");
    parent.payload.thread_id = "parent";
    parent.payload.session_id = "shared-session";
    const shared = { ...meta, payload: { ...meta.payload, session_id: "shared-session" } };
    const copied = { ...meta, payload: { id: "parent", session_id: "shared-session" } };
    const unrelated = usage("one", "other-response");
    unrelated.payload.session_id = "alien-session";
    const abort = { ...complete(), payload: { type: "turn_aborted", turn_id: "one" } };
    await fs.writeFile(file, [shared, copied, parent, abort, unrelated, own, complete()].map(line).join("\n"));
    expect(await run()).toMatchObject({ samples: 1, outputTokens: 100, rejected: 0 });
    await fs.writeFile(file, [shared, unrelated, complete()].map(line).join("\n"));
    expect((await run()).samples).toBe(0);
    await fs.writeFile(file, [shared, parent, complete()].map(line).join("\n"));
    expect((await run()).samples).toBe(0);
  });

  it.each([
    ["no completion", [usage()]],
    ["missing timestamp", [{ ...usage(), timestamp: "" }, complete()]],
    ["failed", [usage(), { ...complete(), payload: { ...complete().payload, error: "failure" } }]],
    ["aborted later", [usage(), complete(), { ...complete(), payload: { type: "turn_aborted", turn_id: "one" } }]],
    ["invalid duration", [usage(), complete("one", 0)]],
    ["incomplete count", [usage("one", "resp", -2000, 100, 200), complete()]],
    ["foreign owner", [{ ...usage(), payload: { ...usage().payload, thread_id: "other" } }, complete()]],
    ["conflicting duplicate", [usage(), usage("one", "resp", -2000, 101), complete()]],
    ["invalid reasoning", [usage(), usage("one", "resp2", -1000, 1, 101), complete()]],
    ["impossible start", [usage(), complete("one", 1000)]],
    ["after completion", [usage("one", "resp", 9000), complete()]],
    ["no reported total", [{ ...usage(), payload: { ...usage().payload, turn_token_usage: undefined } }, complete()]],
    ["bad terminal update", [usage(), complete(), complete("one", -1000)]],
  ] as const)("excludes %s", async (_label, entries) => {
    await fs.writeFile(file, log(...entries));
    expect(await run()).toMatchObject({ samples: 0, tokensPerSecond: null, medianDurationMs: null, medianFirstTokenMs: null });
  });

  it("supports compressed archives, active-file precedence, measured zero waits and p95 from 20 turns", async () => {
    const many = Array.from({ length: 20 }, (_, i) => [
      usage(String(i), "r" + i, 1000, 10), complete(String(i), (i + 1) * 1000, 0, (i + 1) * 1000),
    ]).flat();
    const archived = path.join(archive, path.basename(file) + ".zst");
    await fs.writeFile(archived, zstdCompressSync(Buffer.from(log(...many))));
    const read = () => readTurnDetails(scope, [archive, sessions], root);
    expect(await read()).toMatchObject({ samples: 20, p95DurationMs: 19000 });
    await fs.writeFile(file, log(usage(), tool("a", { exit_code: 0 }, 1000, 1000), complete()));
    expect(await read()).toMatchObject({ samples: 1, tools: { durationMs: 0, waitMs: 0, succeeded: 1 } });
    expect(await fs.readdir(archive)).toEqual([path.basename(archived)]);
  });

  it("does not turn a missing, damaged, unowned or unrelated log into a zero-speed sample", async () => {
    expect(await run()).toMatchObject({ samples: 0, missingSessions: 1 });
    await fs.writeFile(path.join(sessions, "other.jsonl"), log(usage(), complete()));
    await fs.writeFile(file, log(usage(), complete()) + "{");
    expect(await run()).toMatchObject({ samples: 0, skippedFiles: 1 });
    await fs.writeFile(file, log(usage(), complete()).replace(id, "other"));
    expect((await run()).samples).toBe(0);
    expect((await readTurnDetails({ ...scope, provider: "claude" }, [sessions], root)).samples).toBe(0);
  });
});

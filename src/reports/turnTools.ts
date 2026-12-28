type Data = Record<string, unknown>;
export function record(value: unknown): Data | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Data : undefined;
}

export function identifier(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() && Buffer.byteLength(value) <= 256 ? value : undefined;
}

export function natural(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const kinds = new Set(["CommandExecution", "McpToolCall", "DynamicToolCall", "FileChange",
  "WebSearch", "ImageView", "ImageGeneration", "Extension"]);

function outcome(item: Data) {
  if (item.status === "declined") return "declined";
  const command = item.type === "CommandExecution";
  if (command && Number.isSafeInteger(item.exit_code) && item.exit_code !== 0) return "nonzeroExits";
  if (item.status === "failed" || item.success === false || item.error != null || record(item.result)?.isError === true) return "errors";
  if (item.status === "completed" || item.success === true || (command && item.exit_code === 0)) return "succeeded";
  return "unknown";
}

/** Retain times and classification only. Tool arguments, names and results never enter the accumulator. */
export function completedTool(payload: Data, timestamp: number) {
  const item = record(payload.item);
  const id = identifier(item?.id);
  if (!id || !item || typeof item.type !== "string" || !kinds.has(item.type)) return;
  const native = record(item.duration);
  const start = payload.started_at_ms, end = payload.completed_at_ms;
  const interval = natural(start) && start > 0 && natural(end) && end >= start ? end - start : null;
  const ms = native && natural(native.secs) && natural(native.nanos) && native.nanos < 1e9
    && Number.isSafeInteger(native.secs * 1000)
    ? native.secs * 1000 + native.nanos / 1e6 : interval;
  const at = interval !== null && natural(end) ? end : timestamp;
  return { id, outcome: outcome(item), ms, at } as const;
}

export type Tool = NonNullable<ReturnType<typeof completedTool>>;

export function emptyTools() {
  return { calls: 0, measured: 0, durationMs: null as number | null, waitMs: null as number | null,
    slow: 0, errors: 0, nonzeroExits: 0, declined: 0, unknown: 0, succeeded: 0 };
}

/** Sum durations for workload. Merge overlapping intervals within each turn for elapsed tool time. */
export function addTools(total: ReturnType<typeof emptyTools>, tools: Iterable<Tool>, from: number, to: number) {
  const spans: Array<[number, number]> = [];
  for (const tool of tools) {
    if (tool.at < from || tool.at > to) continue;
    total.calls++;
    total[tool.outcome]++;
    if (tool.ms === null) continue;
    total.measured++;
    if (tool.ms >= 10000) total.slow++;
    total.durationMs = (total.durationMs ?? 0) + tool.ms;
    spans.push([Math.max(from, tool.at - tool.ms), tool.at]);
  }
  let until = from;
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    total.waitMs = (total.waitMs ?? 0) + Math.max(0, end - Math.max(start, until));
    until = Math.max(until, end);
  }
}

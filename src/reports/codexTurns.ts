import { isIsoTimestamp } from "../portable/usageEventCodec";
import { completedTool, identifier, natural, record, type Tool } from "./turnTools";
import { inPeriod, type InsightFilter } from "./readOnlyUsage";

type Data = Record<string, unknown>;
interface Terminal {
  timestamp: string;
  duration: number;
  first: number | null;
  start: number | null;
}

interface Turn {
  invalid: boolean;
  first: number;
  last: number;
  output: number;
  reported?: number;
  terminal?: Terminal;
  tools: Map<string, Tool>;
}

function tokens(payload: Data) {
  const usage = record(payload.usage);
  const input = usage?.input_tokens, output = usage?.output_tokens;
  const cached = usage?.cached_input_tokens ?? 0, reasoning = usage?.reasoning_output_tokens ?? 0;
  const cumulative = record(payload.turn_token_usage)?.output_tokens;
  if (!natural(input) || !natural(output) || !natural(cached) || !natural(reasoning)
    || cached > input || reasoning > output || !natural(cumulative) || cumulative < output) return;
  return { input, output, cached, reasoning, cumulative };
}

function terminal(payload: Data, timestamp: string): Terminal | undefined {
  const duration = payload.duration_ms, first = payload.time_to_first_token_ms, start = payload.started_at;
  if (payload.error != null || payload.status === "failed" || !natural(duration) || duration === 0) return;
  if (start != null && (!natural(start) || !Number.isSafeInteger(start * 1000))) return;
  return {
    timestamp, duration, first: natural(first) && first <= duration ? first : null,
    start: natural(start) ? start * 1000 : null,
  };
}

export interface TurnSample { duration: number; first: number | null; output: number; at: number; tools: Iterable<Tool> }

/** A short-lived, per-file join. Only owned response records establish output. A token_count
 * snapshot is often a mirror, so it must never be added to the per-request sum. */
export class CodexTurns {
  private owner?: string;
  private requestSession?: string;
  private copiedMetadata = false;
  private readonly turns = new Map<string, Turn>();
  private readonly seen = new Map<string, { turn: Turn; signature: string }>();
  constructor(private readonly expected?: string) {}

  observe(entry: Data) {
    const payload = record(entry.payload);
    if (!payload) return;
    if (entry.type === "session_meta") {
      const owner = identifier(payload.id) ?? identifier(entry.id) ?? identifier(payload.session_id);
      const session = identifier(payload.session_id) ?? owner;
      if (!owner || (payload.session_id != null && !identifier(payload.session_id))
        || (!this.owner && this.expected && owner !== this.expected)) throw new Error("Unverified rollout owner");
      // A subagent has its own thread but can share the parent's request session. Later
      // embedded metadata is a copy and must never replace the first verified owner.
      this.owner ??= owner;
      this.requestSession ??= session;
      this.copiedMetadata = this.owner !== owner || this.requestSession !== session;
      return;
    }
    const usage = entry.type === "token_usage_record";
    const type = payload.type;
    const tool = type === "item_completed";
    if (!usage && (entry.type !== "event_msg" || (!tool && type !== "task_complete" && type !== "turn_aborted"
      && type !== "task_failed"))) return;
    const key = identifier(payload.turn_id);
    if (!key || !this.owner) return;
    if ((usage || tool || payload.thread_id !== undefined) && payload.thread_id !== this.owner) return;
    if (usage && payload.session_id != null && payload.session_id !== this.requestSession) return;
    if (this.copiedMetadata) {
      if (!usage) return;
      this.copiedMetadata = false;
    }

    const turn = this.turns.get(key) ?? {
      invalid: false, output: 0, first: Infinity, last: -Infinity, tools: new Map<string, Tool>(),
    };
    this.turns.set(key, turn);
    const timestamp = entry.timestamp;
    if (typeof timestamp !== "string" || !isIsoTimestamp(timestamp)) {
      if (!tool) turn.invalid = true;
      return;
    }
    const time = Date.parse(timestamp);
    if (usage) {
      const response = identifier(payload.response_id);
      const counts = tokens(payload);
      if (!response || !counts) { turn.invalid = true; return; }
      const signature = JSON.stringify([time, counts]);
      const old = this.seen.get(response);
      if (old) {
        if (old.turn !== turn || old.signature !== signature) old.turn.invalid = turn.invalid = true;
        return;
      }
      this.seen.set(response, { turn, signature });
      turn.output += counts.output;
      if (!Number.isSafeInteger(turn.output) || (turn.reported !== undefined && turn.reported > counts.cumulative)) turn.invalid = true;
      turn.reported = counts.cumulative;
      turn.first = Math.min(time, turn.first);
      turn.last = Math.max(time, turn.last);
    } else if (tool) {
      const item = completedTool(payload, time);
      if (item) turn.tools.set(item.id, item);
    } else {
      const next = type === "task_complete" && terminal(payload, timestamp);
      if (!next || (turn.terminal && JSON.stringify(next) !== JSON.stringify(turn.terminal))) turn.invalid = true;
      if (next) turn.terminal = next;
    }
  }

  finish(filter: InsightFilter) {
    if (!this.owner) throw new Error("Missing rollout owner");
    const samples: TurnSample[] = [];
    let rejected = 0;
    for (const turn of this.turns.values()) {
      const end = turn.terminal;
      if (!end || !inPeriod(end.timestamp, filter)) {
        if (!end && turn.invalid && Number.isFinite(turn.last) && inPeriod(new Date(turn.last).toISOString(), filter)) rejected++;
        continue;
      }
      const at = Date.parse(end.timestamp);
      if (turn.invalid || turn.output !== turn.reported || turn.last > at
        || (end.start !== null && turn.first < end.start)) {
        rejected++;
        continue;
      }
      samples.push({ duration: end.duration, first: end.first, at, output: turn.output, tools: turn.tools.values() });
    }
    return { owner: this.owner, samples, rejected };
  }
}

import type { CodexTokenEvent as Event } from "./codex-log-reader";

export interface Rollout {
  events: Event[];
  thread?: string;
  parent?: string;
  start?: number;
  end?: number;
}

export interface ReplayEvidence {
  onReplay?: (copy: Event, original?: Event) => void;
  onUncertainFork?: (count: number, missingParent: boolean) => void;
}

interface Evidence {
  response?: string;
  cumulative?: string;
}

// Keep linking hints ephemeral. They never enter user reports or archives.
const evidence = new WeakMap<Event, Evidence>();
export function rememberCall(event: Event, response?: string, cumulative?: string): void {
  evidence.set(event, { response, cumulative });
}

function sameCall(a: Event, b: Event): boolean {
  if (a.model !== b.model || a.inputTokens !== b.inputTokens || a.outputTokens !== b.outputTokens
    || a.cachedInputTokens !== b.cachedInputTokens || a.cacheCreationTokens !== b.cacheCreationTokens
    || a.totalTokens !== b.totalTokens || a.reasoningOutputTokens !== b.reasoningOutputTokens
    || (a.speed && b.speed && a.speed !== b.speed)) return false;
  const left = evidence.get(a), right = evidence.get(b);
  const aId = a.compactionResponseId ?? left?.response ?? a.sourceEventId;
  const bId = b.compactionResponseId ?? right?.response ?? b.sourceEventId;
  if (aId || bId) return !!aId && aId === bId;
  if (left?.cumulative && right?.cumulative) return left.cumulative === right.cumulative;
  return Date.parse(a.timestamp) === Date.parse(b.timestamp);
}

function overlap(parent: Event[], child: Event[], limit: number): { offset: number; count: number } {
  // A fork can copy a prefix, or only the tail left after compaction.
  // Never search for isolated matches inside a child's own work.
  let count = 0;
  while (count < Math.min(limit, parent.length) && sameCall(parent[count], child[count])) count++;
  if (count) return { offset: 0, count };
  for (let offset = Math.max(1, parent.length - limit); offset < parent.length; offset++) {
    if (!sameCall(parent[offset], child[0])) continue;
    const length = parent.length - offset;
    let matched = 1;
    while (matched < length && sameCall(parent[offset + matched], child[matched])) matched++;
    if (matched === length) return { offset, count: length };
  }
  return { offset: 0, count: 0 };
}

/** Preserve fallback ordinals even if a copied request shares its timestamp
 * and model with new work. Never change cached events. */
export function withOrdinals(events: Event[]): Event[] {
  const ordinals = new Map<string, number>();
  return events.map(event => {
    if (event.sourceEventId || event.compactionResponseId) return event;
    const key = JSON.stringify([Date.parse(event.timestamp), event.model]);
    const ordinal = ordinals.get(key) ?? 0;
    ordinals.set(key, ordinal + 1);
    return { ...event, sourceOrdinal: ordinal };
  });
}

export function ownedUsage(child: Rollout, parent?: Rollout, hooks: ReplayEvidence = {}): Event[] {
  const { events, start, end } = child;
  if (!child.parent || !events.length || end === 0) return events;
  if (start !== undefined && end !== undefined && start < end) {
    const ordered = withOrdinals(events);
    for (let i = start; i < end; i++) hooks.onReplay?.(ordered[i]);
    return ordered.slice(0, start).concat(ordered.slice(end));
  }
  const limit = end ?? events.length;
  if (!parent || parent.thread !== child.parent || parent.parent === child.thread) {
    hooks.onUncertainFork?.(limit, true);
    return events;
  }
  const { offset, count } = overlap(parent.events, events, limit);
  if (!count) {
    hooks.onUncertainFork?.(limit, false);
    return events;
  }
  const ordered = withOrdinals(events);
  if (hooks.onReplay) {
    const original = withOrdinals(parent.events);
    for (let i = 0; i < count; i++) hooks.onReplay(ordered[i], original[offset + i]);
  }
  return ordered.slice(count);
}

import type { ClaudeUsageEntry } from "./jsonl-reader";

export interface ClaudeOrigin {
  request?: string;
  message: string;
  sidechain: boolean;
  nested: boolean;
  inherited?: boolean;
  advisor?: number;
}

// Keep request identifiers out of reports and serialized usage.
const origins = new WeakMap<ClaudeUsageEntry, ClaudeOrigin>();

export function claudeOrigin(entry: ClaudeUsageEntry): ClaudeOrigin | undefined {
  return origins.get(entry);
}

export function distinctRequestId(message: string, request: string, advisor?: number): string {
  const identity = JSON.stringify(["request", message, request]);
  return advisor === undefined ? identity : JSON.stringify(["advisor", identity, advisor]);
}

/** Parsing metadata stays in the reader, out of portable records and reports. */
export interface ClaudeCandidate {
  inheritedFrom?: string;
  entry: ClaudeUsageEntry;
  request?: string;
  uuid?: string;
  parent?: string;
  sidechain: boolean;
  nested: boolean;
  advisors: ClaudeUsageEntry[];
}

function volume(entry: ClaudeUsageEntry): number {
  return entry.inputTokens + entry.outputTokens + entry.cacheCreationTokens + entry.cacheReadTokens;
}

function preferred(a: ClaudeCandidate, b: ClaudeCandidate): ClaudeCandidate {
  if (!!a.inheritedFrom !== !!b.inheritedFrom) return a.inheritedFrom ? b : a;
  if (a.sidechain !== b.sidechain) return a.sidechain ? b : a;
  if (a.nested !== b.nested) return a.nested ? b : a;
  const left = a.entry, right = b.entry;
  const difference = volume(left) - volume(right)
    || a.advisors.length - b.advisors.length
    || Number(left.costUSD !== undefined) - Number(right.costUSD !== undefined)
    || Number(left.cacheCreation1hTokens !== undefined) - Number(right.cacheCreation1hTokens !== undefined)
    || Date.parse(right.timestamp) - Date.parse(left.timestamp)
    || right.session.localeCompare(left.session);
  return difference >= 0 ? a : b;
}

function sameInput(a: ClaudeUsageEntry, b: ClaudeUsageEntry): boolean {
  return a.model === b.model && a.inputTokens === b.inputTokens
    && a.cacheCreationTokens === b.cacheCreationTokens && a.cacheReadTokens === b.cacheReadTokens;
}

/** Resolve copies before filtering dates. Only explicit request identifiers
 * can join different sessions. Independent gateway calls may reuse message IDs. */
export function selectClaudeUsage(candidates: ClaudeCandidate[], start?: Date, end?: Date): ClaudeUsageEntry[] {
  const primary = new Set<string>();
  const slots = new Map<string, number>();
  const blocks = new Map<string, number>();
  const selected: ClaudeCandidate[] = [];
  const sessionKey = (entry: ClaudeUsageEntry) => JSON.stringify([entry.session, entry.sourceEventId]);
  for (const candidate of candidates) {
    if (!candidate.sidechain && candidate.entry.sourceEventId) primary.add(sessionKey(candidate.entry));
  }
  for (const candidate of candidates) {
    const { entry, request, uuid, parent, sidechain } = candidate;
    const message = entry.sourceEventId;
    if (!message) {
      selected.push(candidate);
      continue;
    }
    const session = sessionKey(entry);
    if (sidechain && primary.has(session)) continue;
    const key = request ? JSON.stringify(["request", message, request])
      : JSON.stringify(["snapshot", session, Date.parse(entry.timestamp)]);
    let index = slots.get(key);
    if (!request && parent && index === undefined) {
      const previous = blocks.get(JSON.stringify([session, parent]));
      if (previous !== undefined && sameInput(selected[previous].entry, entry)) index = previous;
    }
    if (index === undefined) {
      index = selected.length;
      selected.push(candidate);
    } else {
      const current = selected[index];
      const best = preferred(current, candidate);
      // The first timestamp anchors an existing streaming request in storage.
      // Keep that anchor when the same transcript gains a fuller snapshot.
      const earlier = Date.parse(current.entry.timestamp) <= Date.parse(entry.timestamp) ? current : candidate;
      selected[index] = entry.session === current.entry.session && best.entry.timestamp !== earlier.entry.timestamp
        ? { ...best, entry: { ...best.entry, timestamp: earlier.entry.timestamp } }
        : best;
    }
    slots.set(key, index);
    if (uuid && !request) blocks.set(JSON.stringify([session, uuid]), index);
  }

  const result: ClaudeUsageEntry[] = [];
  // Qualify every colliding request. An encounter order cannot identify the
  // original when another file or a later scan presents the calls in reverse.
  const identityKey = (entry: ClaudeUsageEntry) =>
    JSON.stringify([entry.session, entry.sourceEventId, Date.parse(entry.timestamp), entry.model]);
  const seen = new Set<string>();
  const collisions = new Set<string>();
  for (const { entry } of selected) {
    if (!entry.sourceEventId) continue;
    const key = identityKey(entry);
    if (seen.has(key)) collisions.add(key);
    seen.add(key);
  }
  for (const { entry, advisors, request, sidechain, nested, inheritedFrom } of selected) {
    const time = Date.parse(entry.timestamp);
    if ((start && time < start.getTime()) || (end && time > end.getTime())) continue;
    let identity = entry.sourceEventId;
    if (identity && request && collisions.size && collisions.has(identityKey(entry))) {
      identity = distinctRequestId(identity, request);
    }
    const main = identity === entry.sourceEventId ? entry : { ...entry, sourceEventId: identity };
    const origin = entry.sourceEventId
      ? { message: entry.sourceEventId, request, sidechain, nested, ...(inheritedFrom ? { inherited: true } : {}) }
      : undefined;
    if (origin) origins.set(main, origin);
    result.push(main);
    for (const [index, advisor] of advisors.entries()) {
      const call = {
        ...advisor, timestamp: entry.timestamp,
        ...(identity ? { sourceEventId: JSON.stringify(["advisor", identity, index]) } : {}),
      };
      if (origin) origins.set(call, { ...origin, advisor: index });
      result.push(call);
    }
  }
  return result;
}

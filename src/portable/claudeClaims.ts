import { createHash } from "node:crypto";
import { claudeOrigin, distinctRequestId, type ClaudeOrigin } from "../pricing/claude-selection";
import { fromClaudeEntries } from "./eventAdapters";
import type { ClaudeUsageEntry } from "../pricing/jsonl-reader";
import type { PortableIngestState, PortableUsageEvent } from "./types";

// Each digest uses 128 bits of SHA-256. A parent needs only a presence
// marker. A request also carries a digest of its previously accepted owner.
type Claims = string[];
type Event = PortableUsageEvent;
interface Candidate {
  entry: ClaudeUsageEntry;
  event: Event;
  origin: ClaudeOrigin;
  source: string;
  requestKey?: string;
  parentKey: string;
  volume: number;
}

function digest(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

function baseMessage(origin: ClaudeOrigin): string {
  return origin.advisor === undefined ? origin.message : JSON.stringify(["advisor", origin.message, origin.advisor]);
}

// The first observation may have arrived alone or in a different file.
// Only reuse an owner if it matches this exact session, message, instant and model.
function alternateId(entry: ClaudeUsageEntry, origin: ClaudeOrigin, request: string): string {
  const base = baseMessage(origin);
  const sourceEventId = entry.sourceEventId === base
    ? distinctRequestId(origin.message, request, origin.advisor) : base;
  return fromClaudeEntries([{ ...entry, sourceEventId }])[0].id;
}

/**
 * Source files are read independently. Join only explicit request copies and
 * same-session sidechain replays. The index lives in the local ingest state,
 * never in exported events. Losing it cannot remove an existing event.
 */
export class ClaudeClaims {
  private readonly candidates: Candidate[] = [];
  private readonly claimsBySource = new Map<string, Claims>();
  private readonly skipped = new Set<Event>();

  /** Rebuild local evidence only for requests already committed to the protected partition. */
  rememberStored(source: string, entries: ClaudeUsageEntry[], stored: ReadonlySet<string>): void {
    const claims: Claims = [];
    const pending = new Map<string, { event: Event; origin: ClaudeOrigin } | null>();
    const claim = (event: Event, origin: ClaudeOrigin) => {
      const { request, message, advisor, sidechain } = origin;
      if (!sidechain) claims.push(digest(["parent", event.sessionKey, message, advisor]));
      if (request) claims.push(digest(["request", request, message, advisor]) + event.id.slice(0, 32));
    };
    for (const [i, event] of fromClaudeEntries(entries).entries()) {
      const origin = claudeOrigin(entries[i]);
      if (!origin) continue;
      if (stored.has(event.id)) {
        claim(event, origin);
        if (!origin.request) pending.set(event.id, null);
      } else if (origin.request) {
        const alternate = alternateId(entries[i], origin, origin.request);
        if (!stored.has(alternate)) continue;
        if (entries[i].sourceEventId === baseMessage(origin)) {
          claim({ ...event, id: alternate }, origin);
        } else {
          // A request first seen alone can retain the base ID. Only one
          // unmatched request may claim that ID when rebuilding the index.
          pending.set(alternate, pending.has(alternate) ? null : { event: { ...event, id: alternate }, origin });
        }
      }
    }
    for (const match of pending.values()) if (match) claim(match.event, match.origin);
    if (claims.length) this.claimsBySource.set(source, claims);
  }

  collect(source: string, entries: ClaudeUsageEntry[], events: Event[]): void {
    for (const [i, entry] of entries.entries()) {
      const origin = claudeOrigin(entry);
      if (!origin) continue;
      const event = events[i];
      const { request, message, advisor } = origin;
      this.candidates.push({
        source, origin, entry, event,
        parentKey: digest(["parent", event.sessionKey, message, advisor]),
        requestKey: request ? digest(["request", request, message, advisor]) : undefined,
        volume: event.inputTokens + event.outputTokens + event.cacheReadTokens + event.cacheCreationTokens,
      });
    }
  }

  resolve(previous: PortableIngestState): void {
    if (!this.candidates.length) return;
    const parents = new Set<string>();
    const owners = new Map<string, string>();
    const wanted = new Set<string>();
    const wantedIds = new Set<string>();
    const requestById = new Map<string, string>();
    for (const candidate of this.candidates) {
      if (candidate.requestKey) wanted.add(candidate.requestKey);
      if (candidate.origin.sidechain) wanted.add(candidate.parentKey);
      else parents.add(candidate.parentKey);
      wantedIds.add(candidate.event.id);
    }
    const existing = new Set<string>();
    function remember(claims: Claims, overlaps: boolean) {
      for (const claim of claims) {
        const key = claim.slice(0, 32);
        if (overlaps && claim.length === 64) requestById.set(claim.slice(32), key);
        if (!wanted.has(key)) continue;
        if (claim.length === 32) parents.add(key);
        else owners.set(key, claim.slice(32));
      }
    }
    for (const claims of this.claimsBySource.values()) remember(claims, false);
    for (const state of Object.values(previous.sources)) {
      if (state.provider !== "claude") continue;
      // Only a source sharing an event ID needs a reverse ownership lookup.
      // Avoid allocating a short string for every archived ID on each poll.
      let overlaps = false;
      for (const id of state.eventIds ?? []) {
        if (!wantedIds.has(id)) continue;
        existing.add(id);
        overlaps = true;
      }
      if (state.claudeClaims) remember(state.claudeClaims, overlaps);
    }
    // A prior import may have seen only a copy. Retain the committed ID rather
    // than inserting the same request again under a different session.
    this.candidates.sort((a, b) =>
      Number(existing.has(b.event.id)) - Number(existing.has(a.event.id))
      || Number(!!a.origin.inherited) - Number(!!b.origin.inherited)
      || Number(a.origin.sidechain) - Number(b.origin.sidechain)
      || Number(a.origin.nested) - Number(b.origin.nested)
      || b.volume - a.volume
      || Number(b.entry.costUSD !== undefined) - Number(a.entry.costUSD !== undefined)
      || Number(b.entry.cacheCreation1hTokens !== undefined) - Number(a.entry.cacheCreation1hTokens !== undefined)
      || a.event.occurredAt.localeCompare(b.event.occurredAt)
      || a.source.localeCompare(b.source));
    const selected = new Set<string>();
    for (const { event, entry, origin, source, requestKey, parentKey } of this.candidates) {
      const claims = this.claimsBySource.get(source) ?? [];
      this.claimsBySource.set(source, claims);
      const owner = requestKey && owners.get(requestKey);
      if (!origin.sidechain) {
        // A mirrored parent still proves that a sidechain in its own session
        // is replaying usage, even if another transcript owns the request.
        claims.push(parentKey);
      }
      // Separate real calls that collide on the legacy session/message/time
      // identity. Use the same alternate ID as two calls in a single log.
      const priorRequest = requestById.get(event.id.slice(0, 32));
      if (owner && origin.request && !event.id.startsWith(owner)) {
        const alternate = alternateId(entry, origin, origin.request);
        if (alternate.startsWith(owner)) event.id = alternate;
      } else if (!owner && requestKey && origin.request && priorRequest && priorRequest !== requestKey) {
        event.id = fromClaudeEntries([{ ...entry,
          sourceEventId: distinctRequestId(origin.message, origin.request, origin.advisor) }])[0].id;
      }
      const ownerId = event.id.slice(0, 32);
      if ((owner && owner !== ownerId) || (origin.sidechain && parents.has(parentKey))
        || selected.has(event.id)) {
        this.skipped.add(event);
        continue;
      }
      selected.add(event.id);
      if (requestKey) {
        owners.set(requestKey, ownerId);
        requestById.set(ownerId, requestKey);
        claims.push(requestKey + ownerId);
      }
    }
  }

  includes(event: Event): boolean {
    return !this.skipped.has(event);
  }

  state(source: string, previous?: Claims): { claudeClaims?: Claims } {
    const current = this.claimsBySource.get(source);
    if (!current) return previous ? { claudeClaims: previous } : {};
    const claims = [...new Set([...(previous ?? []), ...current])];
    return claims.length ? { claudeClaims: claims } : {};
  }
}

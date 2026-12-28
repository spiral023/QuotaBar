import { codexPricingModel, storedCodexTier } from "../pricing/codex-pricing";
import { sumBreakdown, type ModelPricing } from "../pricing/cost-calculator";
import { costForUsage } from "../pricing/portableCost";
import { LiteLLMFetcher } from "../pricing/litellm-fetcher";
import { lacksStoredPrice } from "../pricing/stored-cost";
import type { PortableProvider, PortableUsageEvent as Event } from "./types";
import { monthKeyOf, TOKEN_FIELDS } from "./usageEventCodec";

function counters() {
  return {
    stored: 0, legacy: 0, storedUnpriced: 0, storedTokens: 0,
    reconstructed: 0, reconstructedTokens: 0, matched: 0, differentUsage: 0,
    missing: 0, missingTokens: 0, missingPriced: 0, missingEstimateUSD: 0,
    withinHistory: 0, withinTokens: 0, withinCompressed: 0, withinPriced: 0, withinEstimateUSD: 0,
    beyondHistory: 0, beforeHistory: 0, noHistory: 0,
    missingCompressed: 0, missingHeadless: 0, unavailable: 0, unavailableTokens: 0,
    unavailableInSeenSession: 0, unavailableWithoutSession: 0, sameUsageOtherId: 0, ambiguousOtherId: 0,
    possibleDuplicates: 0, duplicateTokens: 0, duplicateStoredUSD: 0,
    repeatedSnapshots: 0, linkedCopies: 0, markedIntervals: 0,
    changedInput: 0, changedOutput: 0, changedReads: 0, changedWrites: 0, changedReasoning: 0,
    differentUsageDeltaTokens: 0, largerSourceCounts: 0, smallerSourceCounts: 0,
    knownHourWrites: 0, hourWriteTokens: 0, unknownCacheSplit: 0, longInputs: 0,
    recordedPrices: 0, comparablePrices: 0, noHistoricalRate: 0, differentPrices: 0,
    priceDeltaUSD: 0, higherPrices: 0, lowerPrices: 0, higherByUSD: 0, lowerByUSD: 0,
    currentTierDiffers: 0, tierUnknown: 0, ambiguous: 0, unpriced: 0, missingUnpriced: 0,
    longPriceChanges: 0, longDeltaUSD: 0, hourPriceChanges: 0, hourDeltaUSD: 0,
    currentConfigEstimates: 0, explicitTierDiffers: 0,
  };
}

type Counts = ReturnType<typeof counters>;
type CopyEvidence = "repeatedSnapshots" | "linkedCopies" | "markedIntervals";
export type ReviewPeriod = Counts & { provider: PortableProvider; period: string };
type Buckets = [Counts, Counts];

function volume(event: Event): number {
  return event.inputTokens + event.cacheReadTokens + event.cacheCreationTokens + event.outputTokens;
}

function identical(a: Event, b: Event): boolean {
  return a.model === b.model && a.provider === b.provider && a.sessionKey === b.sessionKey
    && (a.occurredAt === b.occurredAt || Date.parse(a.occurredAt) === Date.parse(b.occurredAt))
    && TOKEN_FIELDS.every(key => a[key] === b[key]);
}

// A timestamp and equal counters can point at an identity change. They
// cannot establish shared ownership. Use this only to qualify gaps.
function usageKey(event: Event): string {
  return JSON.stringify([event.provider, Date.parse(event.occurredAt), event.model, ...TOKEN_FIELDS.map(key => event[key])]);
}

function calculate(event: Event, price: ModelPricing, speed = storedCodexTier(event.pricingVersion)) {
  if (event.costUSD !== undefined) return event.costUSD;
  const cost = costForUsage(event, price, speed ?? "standard");
  return cost ? sumBreakdown(cost) : undefined;
}

/** One in-memory join. Each non-legacy stored ID is counted exactly once as
 * matched, changed, ambiguous, a possible copy, or unavailable. */
export class UsageComparison {
  private readonly existing = new Map<string, Event>();
  private readonly collisions = new Set<string>();
  private readonly visited = new Set<string>();
  private readonly seenSessions = new Set<string>();
  private readonly unmatchedUsage = new Map<string, number>();
  private readonly copies = new Map<string, CopyEvidence>();
  private readonly byMonth = new Map<string, ReviewPeriod>();
  private readonly fallback = LiteLLMFetcher.forReadOnlyEstimate();
  private readonly totals = { claude: counters(), codex: counters() };
  private readonly edges: Record<PortableProvider, { first: number; last: number } | undefined> = {
    claude: undefined, codex: undefined,
  };
  private repeatedIds = 0;
  private sourceOverlaps = 0;

  constructor(private readonly historical: Map<string, ModelPricing>) {}

  private buckets(event: Event): Buckets {
    const { provider } = event;
    const period = monthKeyOf(event.occurredAt);
    const key = provider + period;
    let month = this.byMonth.get(key);
    if (!month) {
      month = { provider, period, ...counters() };
      this.byMonth.set(key, month);
    }
    return [this.totals[provider], month];
  }

  store(event: Event): void {
    if (event.source === "legacy-reconciliation" || event.synthetic) {
      for (const row of this.buckets(event)) row.legacy++;
      return;
    }
    if (this.existing.has(event.id)) {
      this.repeatedIds++;
      this.collisions.add(event.id);
      return;
    }
    this.existing.set(event.id, event);
    const time = Date.parse(event.occurredAt);
    const range = this.edges[event.provider] ??= { first: time, last: time };
    if (time < range.first) range.first = time;
    if (time > range.last) range.last = time;
    for (const row of this.buckets(event)) {
      row.stored++;
      row.storedTokens += volume(event);
      if (lacksStoredPrice(event)) row.storedUnpriced++;
    }
  }

  possibleCopy(copy: Event, original?: Event, evidence: CopyEvidence = original ? "linkedCopies" : "markedIntervals"): void {
    const stored = this.existing.get(copy.id);
    if (!stored || !identical(stored, copy) || !volume(copy)) return;
    if (original) {
      const owner = this.existing.get(original.id);
      if (!owner || copy.id === original.id || !identical(owner, original) || this.collisions.has(original.id)
        || original.model !== copy.model || !TOKEN_FIELDS.every(key => original[key] === copy[key])) return;
    }
    this.copies.set(copy.id, evidence);
  }

  async compare(event: Event, compressed = false, headless = false): Promise<void> {
    this.seenSessions.add(event.sessionKey);
    if (this.visited.has(event.id)) {
      this.sourceOverlaps++;
      return;
    }
    this.visited.add(event.id);
    const rows = this.buckets(event);
    const previous = this.existing.get(event.id);
    if (!previous && volume(event) > 0) {
      const key = usageKey(event);
      this.unmatchedUsage.set(key, (this.unmatchedUsage.get(key) ?? 0) + 1);
    }
    const knownPrice = previous?.pricingVersion?.split(";")[0];
    const archived = knownPrice && this.historical.get(knownPrice);
    const fromSource = storedCodexTier(event.pricingVersion);
    const fromHistory = storedCodexTier(previous?.pricingVersion);
    const configured = event.pricingVersion?.includes(";via=");
    const long = event.provider === "codex" && volume(event) - event.outputTokens > 272_000;
    const price = archived || await this.fallback.getModelPricing(
      event.provider === "codex" ? codexPricingModel(event.model) : event.model,
    );
    const estimate = event.costUSD ?? (volume(event) === 0 ? 0 : price ? calculate(event, price) : undefined);
    for (const row of rows) {
      row.reconstructed++;
      row.reconstructedTokens += volume(event);
      if (estimate === undefined) row.unpriced++;
      if (event.costUSD !== undefined) row.recordedPrices++;
      if (event.provider === "claude" && event.cacheCreationTokens) {
        if (event.cacheCreation1hTokens === undefined) row.unknownCacheSplit++;
        else if (event.cacheCreation1hTokens > 0) {
          row.knownHourWrites++;
          row.hourWriteTokens += event.cacheCreation1hTokens;
        }
      }
      if (long) row.longInputs++;
      if (!previous) {
        row.missing++;
        row.missingTokens += volume(event);
        const range = this.edges[event.provider];
        if (!range) row.noHistory++;
        else if (Date.parse(event.occurredAt) > range.last) row.beyondHistory++;
        else if (Date.parse(event.occurredAt) < range.first) row.beforeHistory++;
        else {
          row.withinHistory++;
          row.withinTokens += volume(event);
          if (compressed) row.withinCompressed++;
          if (estimate !== undefined) { row.withinPriced++; row.withinEstimateUSD += estimate; }
        }
        if (compressed) row.missingCompressed++;
        if (headless) row.missingHeadless++;
        if (estimate !== undefined) {
          row.missingPriced++;
          row.missingEstimateUSD += estimate;
          if (configured) row.currentConfigEstimates++;
        } else row.missingUnpriced++;
        continue;
      }
      if (this.collisions.has(event.id)) continue;
      if (!identical(previous, event)) {
        row.differentUsage++;
        if (previous.inputTokens !== event.inputTokens) row.changedInput++;
        if (previous.outputTokens !== event.outputTokens) row.changedOutput++;
        if (previous.cacheReadTokens !== event.cacheReadTokens) row.changedReads++;
        if (previous.cacheCreationTokens !== event.cacheCreationTokens) row.changedWrites++;
        if (previous.reasoningOutputTokens !== event.reasoningOutputTokens) row.changedReasoning++;
        const change = volume(event) - volume(previous);
        row.differentUsageDeltaTokens += change;
        if (change > 0) row.largerSourceCounts++;
        if (change < 0) row.smallerSourceCounts++;
        continue;
      }
      row.matched++;
      // A present-day profile cannot establish a historical service tier.
      if (configured && fromSource && fromHistory && fromSource !== fromHistory) row.currentTierDiffers++;
      if (!configured && fromSource && fromHistory && fromSource !== fromHistory) row.explicitTierDiffers++;
      if (!volume(event) || previous.costUSD === undefined || lacksStoredPrice(previous)) continue;
      if (event.provider === "claude" && event.cacheCreationTokens && event.cacheCreation1hTokens === undefined
        && event.costUSD === undefined) continue;
      const historicalTier = configured ? fromHistory : fromSource ?? fromHistory;
      if (event.provider === "codex" && !historicalTier && event.costUSD === undefined) {
        row.tierUnknown++;
        continue;
      }
      const verified = event.costUSD ?? (archived ? calculate(event, archived, historicalTier) : undefined);
      if (verified === undefined) {
        row.noHistoricalRate++;
        continue;
      }
      row.comparablePrices++;
      const delta = verified - previous.costUSD;
      if (Math.abs(delta) > 1e-8) {
        row.differentPrices++;
        row.priceDeltaUSD += delta;
        if (delta > 0) { row.higherPrices++; row.higherByUSD += delta; }
        else { row.lowerPrices++; row.lowerByUSD -= delta; }
        if (long) { row.longPriceChanges++; row.longDeltaUSD += delta; }
        if (event.cacheCreation1hTokens) { row.hourPriceChanges++; row.hourDeltaUSD += delta; }
      }
    }
  }

  finish() {
    const pending = new Map<string, Event[]>();
    for (const [id, event] of this.existing) {
      if (this.collisions.has(id)) {
        for (const row of this.buckets(event)) row.ambiguous++;
      } else if (!this.visited.has(id)) {
        const reason = this.copies.get(id);
        if (!reason && this.unmatchedUsage.size && volume(event) > 0) {
          const key = usageKey(event);
          if (this.unmatchedUsage.has(key)) {
            const group = pending.get(key) ?? [];
            group.push(event);
            pending.set(key, group);
          }
        }
        for (const row of this.buckets(event)) {
          if (reason) {
            row.possibleDuplicates++;
            row[reason]++;
            row.duplicateTokens += volume(event);
            row.duplicateStoredUSD += event.costUSD ?? 0;
          } else {
            row.unavailable++;
            row.unavailableTokens += volume(event);
            if (this.seenSessions.has(event.sessionKey)) row.unavailableInSeenSession++;
            else row.unavailableWithoutSession++;
          }
        }
      }
    }
    for (const [key, group] of pending) {
      const unique = group.length === 1 && this.unmatchedUsage.get(key) === 1;
      for (const event of group) for (const row of this.buckets(event)) {
        if (unique) row.sameUsageOtherId++;
        else row.ambiguousOtherId++;
      }
    }
    const span = (provider: PortableProvider) => {
      const range = this.edges[provider];
      return range && {
        firstDay: new Date(range.first).toISOString().slice(0, 10),
        lastDay: new Date(range.last).toISOString().slice(0, 10),
      };
    };
    return {
      spans: { claude: span("claude"), codex: span("codex") },
      totals: this.totals, months: [...this.byMonth.values()].sort((a, b) =>
        a.period.localeCompare(b.period) || a.provider.localeCompare(b.provider)),
      repeatedIds: this.repeatedIds, sourceOverlaps: this.sourceOverlaps,
    };
  }
}

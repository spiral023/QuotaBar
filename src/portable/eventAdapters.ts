import { priceEvidenceOf } from "../pricing/priceEvidence";
import { usageTimestamp } from "../shared/usageTimestamp";
import { lacksStoredPrice } from "../pricing/stored-cost";
import { storedCodexTier } from "../pricing/codex-pricing";
import type { CodexTokenEvent } from "../pricing/codex-log-reader";
import type { ClaudeUsageEntry } from "../pricing/jsonl-reader";
import { basenameAnySeparator, plainClaudeProjectName } from "../shared/projectName";
import { codexCompactionId, eventId, sessionKey } from "./eventIdentity";
import { PORTABLE_STORE_VERSION, type PortableProvider, type PortableUsageEvent } from "./types";

const reverseProvenance = new WeakMap<object, { id: string; sessionKey: string }>();

export const PORTABLE_USAGE_EVENT_KEYS = Object.freeze([
  "schemaVersion",
  "id",
  "provider",
  "occurredAt",
  "model",
  "projectName",
  "projectId",
  "sessionKey",
  "source",
  "synthetic",
  "inputTokens",
  "outputTokens",
  "cacheCreationTokens",
  "cacheCreation1hTokens",
  "cacheReadTokens",
  "reasoningOutputTokens",
  "costUSD",
  "inputCostUSD",
  "outputCostUSD",
  "cacheCreationCostUSD",
  "cacheReadCostUSD",
  "pricingVersion",
  "priceOrigin", "modelOrigin", "tierOrigin",
  "legacyTarget",
] as const satisfies readonly (keyof PortableUsageEvent)[]);

export function fromClaudeEntries(entries: readonly ClaudeUsageEntry[]): PortableUsageEvent[] {
  const ordinals = new Map<string, number>();
  return entries.map((entry) => {
    const provenance = reverseProvenance.get(entry);
    const occurredAt = normalizeTimestamp(entry.timestamp, "Claude");
    const identitySession = providerIdentitySession(entry.session, entry.sourceEventId);
    const ordinal = entry.sourceEventId ? 0 : nextOrdinal(ordinals, "claude", occurredAt, entry.model, identitySession);
    const projectName = basenameAnySeparator(entry.projectName) ?? plainClaudeProjectName(entry.project) ?? "Unknown project";
    return {
      schemaVersion: PORTABLE_STORE_VERSION,
      id: provenance?.id ?? eventId({ provider: "claude", occurredAt, model: entry.model, session: identitySession, ordinal }),
      provider: "claude",
      occurredAt,
      model: entry.model,
      projectName,
      ...(entry.projectId ? { projectId: entry.projectId } : {}),
      sessionKey: provenance?.sessionKey ?? sessionKey("claude", entry.session),
      source: "claude-log",
      synthetic: false,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      cacheCreationTokens: entry.cacheCreationTokens,
      ...(entry.cacheCreation1hTokens !== undefined ? { cacheCreation1hTokens: entry.cacheCreation1hTokens } : {}),
      cacheReadTokens: entry.cacheReadTokens,
      reasoningOutputTokens: 0,
      ...(entry.costUSD !== undefined ? { costUSD: entry.costUSD } : {}),
      ...(entry.inputCostUSD !== undefined ? { inputCostUSD: entry.inputCostUSD } : {}),
      ...(entry.outputCostUSD !== undefined ? { outputCostUSD: entry.outputCostUSD } : {}),
      ...(entry.cacheCreationCostUSD !== undefined ? { cacheCreationCostUSD: entry.cacheCreationCostUSD } : {}),
      ...(entry.cacheReadCostUSD !== undefined ? { cacheReadCostUSD: entry.cacheReadCostUSD } : {}),
      ...priceMetadata(entry),
    };
  });
}

export function fromCodexEvents(events: readonly CodexTokenEvent[]): PortableUsageEvent[] {
  const ordinals = new Map<string, number>();
  return events.map((entry) => {
    requireValidCodexTokens(entry);
    const provenance = reverseProvenance.get(entry);
    const occurredAt = normalizeTimestamp(entry.timestamp, "Codex");
    const identitySession = providerIdentitySession(entry.session, entry.sourceEventId);
    const ordinal = entry.sourceEventId || entry.compactionResponseId ? 0
      : entry.sourceOrdinal ?? nextOrdinal(ordinals, "codex", occurredAt, entry.model, identitySession);
    const projectName = basenameAnySeparator(entry.projectName);
    return {
      schemaVersion: PORTABLE_STORE_VERSION,
      id: provenance?.id ?? (entry.compactionResponseId
        ? codexCompactionId(entry.compactionResponseId)
        : eventId({ provider: "codex", occurredAt, model: entry.model, session: identitySession, ordinal })),
      provider: "codex",
      occurredAt,
      model: entry.model,
      ...(projectName ? { projectName } : {}),
      ...(entry.projectId ? { projectId: entry.projectId } : {}),
      sessionKey: provenance?.sessionKey ?? sessionKey("codex", entry.session),
      source: "codex-log",
      synthetic: false,
      inputTokens: Math.max(entry.inputTokens - entry.cachedInputTokens - (entry.cacheCreationTokens ?? 0), 0),
      outputTokens: entry.outputTokens,
      cacheCreationTokens: entry.cacheCreationTokens ?? 0,
      cacheReadTokens: entry.cachedInputTokens,
      reasoningOutputTokens: entry.reasoningOutputTokens,
      ...(entry.costUSD !== undefined ? { costUSD: entry.costUSD } : {}),
      ...(entry.inputCostUSD !== undefined ? { inputCostUSD: entry.inputCostUSD } : {}),
      ...(entry.outputCostUSD !== undefined ? { outputCostUSD: entry.outputCostUSD } : {}),
      ...(entry.cacheCreationCostUSD !== undefined ? { cacheCreationCostUSD: entry.cacheCreationCostUSD } : {}),
      ...(entry.cacheReadCostUSD !== undefined ? { cacheReadCostUSD: entry.cacheReadCostUSD } : {}),
      ...priceMetadata(entry),
    };
  });
}

export function toClaudeEntries(events: readonly PortableUsageEvent[]): ClaudeUsageEntry[] {
  return events
    .filter((event) => event.provider === "claude" && !isNeutralInternalMarker(event))
    .map((event) => {
      const projectName = basenameAnySeparator(event.projectName);
      const componentCost = sumFiniteCosts([
        event.inputCostUSD,
        event.outputCostUSD,
        event.cacheCreationCostUSD,
        event.cacheReadCostUSD,
      ]);
      const costUSD = event.costUSD ?? componentCost;
      const entry: ClaudeUsageEntry = {
        provider: "claude",
        timestamp: event.occurredAt,
        model: event.model,
        project: projectName ?? "Unknown project",
        ...(event.projectId ? { projectId: event.projectId } : {}),
        ...priceEvidenceOf(event),
        ...(projectName ? { projectName } : {}),
        session: event.sessionKey,
        inputTokens: event.inputTokens,
        outputTokens: event.outputTokens,
        cacheCreationTokens: event.cacheCreationTokens,
        ...(event.cacheCreation1hTokens !== undefined ? { cacheCreation1hTokens: event.cacheCreation1hTokens } : {}),
        cacheReadTokens: event.cacheReadTokens,
        ...(costUSD !== undefined ? { costUSD } : {}),
        ...(event.costUSD === undefined && componentCost !== undefined && lacksStoredPrice(event) ? { partialPricing: true } : {}),
        ...(event.inputCostUSD !== undefined ? { inputCostUSD: event.inputCostUSD } : {}),
        ...(event.outputCostUSD !== undefined ? { outputCostUSD: event.outputCostUSD } : {}),
        ...(event.cacheCreationCostUSD !== undefined ? { cacheCreationCostUSD: event.cacheCreationCostUSD } : {}),
        ...(event.cacheReadCostUSD !== undefined ? { cacheReadCostUSD: event.cacheReadCostUSD } : {}),
        ...(event.pricingVersion !== undefined ? { pricingVersion: event.pricingVersion } : {}),
      };
      reverseProvenance.set(entry, { id: event.id, sessionKey: event.sessionKey });
      return entry;
    });
}

export function toCodexEvents(events: readonly PortableUsageEvent[]): CodexTokenEvent[] {
  return events
    .filter((event) => event.provider === "codex" && !isNeutralInternalMarker(event))
    .map((event) => {
      const inputTokens = event.inputTokens + event.cacheReadTokens + event.cacheCreationTokens;
      const projectName = basenameAnySeparator(event.projectName);
      const speed = storedCodexTier(event.pricingVersion);
      const entry: CodexTokenEvent = {
        ...(speed ? { speed } : {}),
        timestamp: event.occurredAt,
        model: event.model,
        isFallback: event.modelOrigin ? event.modelOrigin === "assumed" : event.model === "gpt-5",
        ...priceEvidenceOf(event),
        session: event.sessionKey,
        directory: projectName ?? ".",
        ...(event.projectId ? { projectId: event.projectId } : {}),
        ...(projectName ? { projectName } : {}),
        inputTokens,
        cachedInputTokens: event.cacheReadTokens,
        ...(event.cacheCreationTokens ? { cacheCreationTokens: event.cacheCreationTokens } : {}),
        outputTokens: event.outputTokens,
        reasoningOutputTokens: event.reasoningOutputTokens,
        totalTokens: inputTokens + event.outputTokens,
        ...(event.costUSD !== undefined ? { costUSD: event.costUSD } : {}),
        ...(event.inputCostUSD !== undefined ? { inputCostUSD: event.inputCostUSD } : {}),
        ...(event.outputCostUSD !== undefined ? { outputCostUSD: event.outputCostUSD } : {}),
        ...(event.cacheCreationCostUSD !== undefined ? { cacheCreationCostUSD: event.cacheCreationCostUSD } : {}),
        ...(event.cacheReadCostUSD !== undefined ? { cacheReadCostUSD: event.cacheReadCostUSD } : {}),
        ...(event.pricingVersion !== undefined ? { pricingVersion: event.pricingVersion } : {}),
      };
      reverseProvenance.set(entry, { id: event.id, sessionKey: event.sessionKey });
      return entry;
    });
}

export function isNeutralInternalMarker(event: PortableUsageEvent): boolean {
  return event.source === "legacy-reconciliation"
    && event.legacyTarget !== undefined
    && event.inputTokens === 0
    && event.outputTokens === 0
    && event.cacheCreationTokens === 0
    && event.cacheReadTokens === 0
    && event.reasoningOutputTokens === 0
    && [
      event.costUSD,
      event.inputCostUSD,
      event.outputCostUSD,
      event.cacheCreationCostUSD,
      event.cacheReadCostUSD,
    ].every((cost) => cost === undefined || cost === 0);
}

function normalizeTimestamp(value: string, provider: "Claude" | "Codex"): string {
  const normalized = usageTimestamp(value);
  if (!normalized) throw new Error(`Invalid ${provider} timestamp`);
  return normalized;
}

function providerIdentitySession(rawSession: string, sourceEventId: string | undefined): string {
  // Prefer immutable provider source IDs. Coarse encounter ordinals are a retention-first fallback when IDs are absent:
  // shifted/reordered records can gain new IDs, and ingestion deliberately retains the older events rather than deleting history.
  return sourceEventId
    ? JSON.stringify(["provider-session", rawSession, "source-event", sourceEventId])
    : rawSession;
}

/** Preserve a recorded tier across deferred pricing without changing the portable format. */
function priceMetadata(entry: ClaudeUsageEntry | CodexTokenEvent): ReturnType<typeof priceEvidenceOf> & { pricingVersion?: string } {
  const evidence = priceEvidenceOf(entry);
  if (entry.pricingVersion !== undefined) return { ...evidence, pricingVersion: entry.pricingVersion };
  if (entry.speed && !evidence.tierOrigin) evidence.tierOrigin = ("tierSource" in entry && entry.tierSource) || "reported";
  const via = "tierSource" in entry && entry.tierSource ? `;via=${entry.tierSource}` : "";
  return entry.speed ? { ...evidence, pricingVersion: `pending${via};speed=${entry.speed}` } : evidence;
}

function requireValidCodexTokens(entry: CodexTokenEvent): void {
  const values = [entry.inputTokens, entry.cachedInputTokens, entry.cacheCreationTokens ?? 0, entry.outputTokens, entry.reasoningOutputTokens, entry.totalTokens];
  if (values.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new Error("Invalid Codex token counts");
  }
}

function sumFiniteCosts(costs: readonly (number | undefined)[]): number | undefined {
  const defined = costs.filter((cost): cost is number => cost !== undefined && Number.isFinite(cost));
  return defined.length > 0 ? defined.reduce((sum, cost) => sum + cost, 0) : undefined;
}

function nextOrdinal(
  counters: Map<string, number>,
  provider: PortableProvider,
  occurredAt: string,
  model: string,
  rawSession: string,
): number {
  const identity = JSON.stringify([provider, occurredAt, model, rawSession]);
  const ordinal = counters.get(identity) ?? 0;
  counters.set(identity, ordinal + 1);
  return ordinal;
}

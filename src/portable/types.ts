import type { PriceEvidence } from "../pricing/priceEvidence";

export const PORTABLE_STORE_VERSION = 1 as const;
// The local source index evolves independently of the canonical monthly events.
export const INGEST_INDEX_VERSION = 2 as const;
export type PortableStoreVersion = typeof PORTABLE_STORE_VERSION;

export type PortableProvider = "claude" | "codex";
export type PortableEventSource = "claude-log" | "codex-log" | "legacy-reconciliation";

export interface PortableLegacyTarget {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  reasoningOutputTokens: number;
  costUSD: number;
  inputCostUSD: number;
  outputCostUSD: number;
  cacheCreationCostUSD: number;
  cacheReadCostUSD: number;
}

export interface PortableUsageEvent extends PriceEvidence {
  /** Included in cacheCreationTokens, never an additional input category. */
  cacheCreation1hTokens?: number;
  schemaVersion: PortableStoreVersion;
  id: string;
  provider: PortableProvider;
  occurredAt: string;
  model: string;
  projectName?: string;
  projectId?: string;
  sessionKey: string;
  source: PortableEventSource;
  synthetic: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  reasoningOutputTokens: number;
  costUSD?: number;
  inputCostUSD?: number;
  outputCostUSD?: number;
  cacheCreationCostUSD?: number;
  cacheReadCostUSD?: number;
  pricingVersion?: string;
  legacyTarget?: PortableLegacyTarget;
}

export interface PortableStoreMetadata {
  schemaVersion: PortableStoreVersion;
  partitions: Record<string, { eventCount: number; firstAt: string; lastAt: string }>;
  updatedAt: string;
}

export interface PortableIngestState {
  schemaVersion: 1 | typeof INGEST_INDEX_VERSION;
  costEnrichmentVersion?: number;
  /** Existing installations retain history through each provider's last stored instant. */
  protectedThrough?: Record<PortableProvider, number>;
  /** The boundary covers all events that predate project and price provenance. */
  evidenceBoundary?: true;
  sources: Record<string, {
    size: string | number;
    mtimeMs?: number;
    mtimeNs?: string;
    ctimeNs?: string;
    processedAt: string;
    provider?: PortableProvider;
    path?: string;
    eventIds?: string[];
    claudeClaims?: string[];
    codexParentKey?: string;
    codexSuppressed?: string[];
    pendingPricing?: true;
    active?: boolean;
  }>;
}

export interface PortableMigrationState {
  schemaVersion: PortableStoreVersion;
  status: "pending" | "running" | "complete" | "failed";
  usageMigrationVersion: number;
  storeRevision?: string;
  ownerId?: string;
  lastError?: string;
  updatedAt: string;
}

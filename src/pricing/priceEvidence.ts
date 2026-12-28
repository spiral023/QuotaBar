/** Optional observations from ingestion. Their absence on older rows means unknown. */
export interface PriceEvidence {
  priceOrigin?: "recorded" | "historical" | "fallback" | "estimated";
  modelOrigin?: "reported" | "context" | "assumed";
  tierOrigin?: "reported" | "profile" | "config" | "default";
}

export function priceEvidenceOf(value: PriceEvidence): PriceEvidence {
  return {
    ...(value.priceOrigin && { priceOrigin: value.priceOrigin }),
    ...(value.modelOrigin && { modelOrigin: value.modelOrigin }),
    ...(value.tierOrigin && { tierOrigin: value.tierOrigin }),
  };
}

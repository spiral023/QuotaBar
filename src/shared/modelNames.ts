/** Strips Claude-style date suffixes: claude-haiku-4-5-20251001 → claude-haiku-4-5 */
const DATE_SUFFIX = /-20\d{6}$/;

export function normalizeModelName(model: string): string {
  return model.replace(DATE_SUFFIX, "");
}

/** Match only known snapshot formats. Keep other dated variants distinct. */
export function modelFamilyKey(model: string): string {
  return model
    .replace(/^qwen3\.8-max-(?:0902|2026-09-02)$/, "qwen3.8-max")
    .replace(/^(gpt-[\d.]+-[a-z]+)-20\d\d-\d\d-\d\d$/, "$1");
}

/** Zero-cost artifacts that must not appear in charts or tables. */
export function isIgnoredModel(model: string): boolean {
  return model === "<synthetic>" || model === "unknown" || model === "";
}

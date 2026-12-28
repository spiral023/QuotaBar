/** Retain ordinary model identifiers, including known provider namespaces, without exporting a filesystem path. */
export function safeModelLabel(value: string) {
  if (value.includes("\\") || value.includes("\0") || value.length > 200
    || (value.includes("/") && !/^(?:anthropic|openai|openrouter|azure|google|vertex_ai)\/(?:openai\/|anthropic\/)?[a-z0-9._:-]+$/i.test(value))) {
    return "Unknown model";
  }
  return value;
}

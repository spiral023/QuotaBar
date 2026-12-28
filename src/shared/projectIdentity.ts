import { createHash } from "node:crypto";
import path from "node:path";
import { basenameAnySeparator } from "./projectName";

export function validProjectId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

/** Only an actual working directory can identify a project. A folder label,
 * escaped Claude folder name or Codex rollout directory is not sufficient. */
export function projectIdFromCwd(cwd: unknown): string | undefined {
  if (typeof cwd !== "string" || !basenameAnySeparator(cwd)) return;
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/?.])/i.test(cwd);
  if (!windows && !/^\/[^/]/.test(cwd)) return;
  const normalized = windows ? path.win32.normalize(cwd).toLowerCase().replace(/\\+$/, "")
    : path.posix.normalize(cwd).replace(/\/+$/, "");
  if (!basenameAnySeparator(normalized)) return;
  return createHash("sha256").update("quotabar/project/v1\0").update(normalized).digest("hex");
}

/** Slash cannot occur in a legacy basename. This key is internal to the report pipeline. */
export function projectKey(name?: string, id?: string): string {
  return id ? "id/" + id : basenameAnySeparator(name) ?? "Unknown project";
}

import fs from "node:fs/promises";
import path from "node:path";

export type CodexTier = "standard" | "fast" | "flex";
export type CodexTierSetting = { speed: CodexTier; tierSource: "profile" | "config" };

export function parseCodexTier(value: unknown): CodexTier | undefined {
  switch (typeof value === "string" ? value.trim().toLowerCase() : undefined) {
    case "fast":
    case "priority": return "fast";
    case "flex": return "flex";
    case "default":
    case "standard": return "standard";
    default: return undefined;
  }
}

// Only interpret the two relevant scalar settings. Avoid treating examples
// inside multi-line strings, inline tables or unrelated sections as settings.
function* configLines(content: string): Generator<string> {
  let multiline = "", depth = 0;
  for (const raw of content.split(/\r?\n/)) {
    const continuation = multiline || depth;
    let quote = "", end = raw.length;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (multiline) {
        if (ch === "\\" && multiline === '"""') i++;
        else if (raw.startsWith(multiline, i)) {
          i += 2;
          multiline = "";
        }
      } else if (quote) {
        if (ch === "\\" && quote === '"') i++;
        else if (ch === quote) quote = "";
      } else if (ch === "#") {
        end = i;
        break;
      } else if (ch === "'" || ch === '"') {
        if (raw.startsWith(ch.repeat(3), i)) {
          multiline = ch.repeat(3);
          i += 2;
        } else quote = ch;
      } else if (ch === "[" || ch === "{") depth++;
      else if (ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    }
    if (!continuation && !multiline && !depth && !quote) yield raw.slice(0, end).trim();
  }
}

function scalar(value: string): string | undefined {
  if (/^[\w-]+$/.test(value)) return value;
  if (/^'[^']*'$/.test(value)) return value.slice(1, -1);
  if (!value.startsWith('"')) return;
  try {
    const decoded = JSON.parse(value);
    return typeof decoded === "string" ? decoded : undefined;
  } catch { return; }
}

export function parseCodexProfile(content: string): CodexTierSetting | undefined {
  let section: string | undefined, active: string | undefined, global: CodexTier | undefined;
  const profiles = new Map<string, CodexTier>();
  for (const line of configLines(content)) {
    if (line.startsWith("[")) {
      section = /^\[\s*profiles\s*\.\s*(.*?)\s*\]$/.exec(line)?.[1] ?? "";
      continue;
    }
    const match = /^(profile|service_tier|profiles\s*\.\s*(.*?)\s*\.\s*service_tier)\s*=\s*(.+)$/.exec(line);
    if (!match) continue;
    const value = scalar(match[3]);
    if (match[1] === "profile") {
      if (section === undefined) active = value;
      continue;
    }
    const speed = parseCodexTier(value);
    if (!speed || (match[2] && section !== undefined)) continue;
    const name = match[2] ?? section;
    if (name === undefined) global = speed;
    else {
      const profile = scalar(name);
      if (profile) profiles.set(profile, speed);
    }
  }
  const override = active && profiles.get(active);
  if (override) return { speed: override, tierSource: "profile" };
  return global && { speed: global, tierSource: "config" };
}

export async function readCodexProfile(file: string): Promise<CodexTierSetting | undefined> {
  try {
    const stat = await fs.lstat(file);
    if (stat.isFile() && stat.size <= 2 * 1024 * 1024) return parseCodexProfile(await fs.readFile(file, "utf8"));
  } catch {
    // A missing or unreadable config leaves the caller's fallback in place.
  }
}

/** Cache configuration by home only for the lifetime of a single scan. */
export function codexProfiles() {
  const homes = new Map<string, ReturnType<typeof readCodexProfile>>();
  return (baseDir: string) => {
    if (!["sessions", "archived_sessions"].includes(path.basename(baseDir))) return;
    const file = path.resolve(baseDir, "..", "config.toml");
    if (!homes.has(file)) homes.set(file, readCodexProfile(file));
    return homes.get(file);
  };
}

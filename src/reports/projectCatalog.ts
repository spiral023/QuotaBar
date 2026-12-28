import fs from "node:fs/promises";
import path from "node:path";
import { getAppConfigDir } from "../config/paths";
import { updateAppDataFile } from "../portable/appDataLock";
import { validProjectAlias } from "../shared/ipcContract";
import { projectKey, validProjectId } from "../shared/projectIdentity";
import { basenameAnySeparator } from "../shared/projectName";

function parse(raw: string | null): Record<string, string> {
  const values = raw === null ? {} : JSON.parse(raw);
  if (!values || typeof values !== "object" || Array.isArray(values)
    || Object.entries(values).some(([key, value]) => !validProjectId(key) || !validProjectAlias(value))) {
    throw new Error("Invalid project names");
  }
  return values;
}

/** Absolute paths never enter the catalog. Only explicit edits write local names. */
export class ProjectCatalog {
  private readonly anonymous = new Map<string, string>();
  private readonly visible = new Map<string, string>();
  private readonly names = new Map<string, string>();
  private custom: Record<string, string> = {};
  private loading?: Promise<void>;
  constructor(private readonly file = path.join(getAppConfigDir(), "project-names.json")) {}

  load() {
    return this.loading ??= fs.readFile(this.file, "utf8").then(raw => { this.custom = parse(raw); })
      .catch(() => { /* Keep reporting when preferences are missing or damaged. */ });
  }

  forExport(): ProjectCatalog {
    const next = new ProjectCatalog(this.file);
    next.custom = this.custom;
    return next;
  }

  alias(id: string) { return this.custom[id] ?? ""; }

  label(value: string | undefined, anonymous: boolean, id?: string): string {
    const name = basenameAnySeparator(value) ?? "Unknown project";
    if (!id && name === "Unknown project") return name;
    const key = projectKey(name, id);
    if (id) this.names.set(key, name);
    if (anonymous) {
      if (!this.anonymous.has(key)) this.anonymous.set(key, `Project ${this.anonymous.size + 1}`);
      return this.anonymous.get(key)!;
    }
    const base = (id && this.custom[id]) || name;
    let label = id ? base + " · " + id.slice(0, 8) : base;
    let i = 2;
    const initial = label;
    while (this.visible.has(label) && this.visible.get(label) !== key) label = initial + " (" + i++ + ")";
    this.visible.set(label, key);
    return label;
  }

  labelForFilter(key: string, output: ProjectCatalog, anonymous: boolean): string {
    return key.startsWith("id/") ? output.label(this.names.get(key), anonymous, key.slice(3)) : output.label(key, anonymous);
  }

  resolve(label: string, anonymous: boolean): string | null {
    if (label === "Unknown project") return label;
    if (!anonymous) return this.visible.get(label) ?? (/[\\/]|\s· [a-f0-9]{8}(?: \(\d+\))?$/.test(label) ? null : label);
    for (const [key, alias] of this.anonymous) if (alias === label) return key;
    return null;
  }

  async rename(label: string, alias: string, anonymous: boolean): Promise<boolean> {
    const key = this.visible.get(label);
    if (anonymous || !key?.startsWith("id/") || !validProjectAlias(alias)) return false;
    const id = key.slice(3);
    if (!validProjectId(id)) return false;
    try {
      let next!: Record<string, string>;
      await updateAppDataFile(this.file, raw => {
        next = parse(raw);
        if (alias.trim()) next[id] = alias.trim();
        else delete next[id];
        return JSON.stringify(next) + "\n";
      });
      this.custom = next;
      this.visible.delete(label);
      return true;
    } catch { return false; }
  }
}

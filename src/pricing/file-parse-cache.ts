import fs from "node:fs/promises";
import path from "node:path";

interface CacheEntry<T> {
  fingerprint: string;
  value: T;
  items: number;
}

export class FileParseCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private items = 0;

  /** Array items bound parsed event retention; this is not a byte limit. */
  constructor(private readonly maxEntries = 128, private readonly maxItems = 100_000,
    private readonly sizeOf: (value: T) => number = value => Array.isArray(value) ? value.length : 1) {
    if (![maxEntries, maxItems].every(value => Number.isSafeInteger(value) && value > 0)) {
      throw new Error("Invalid parse cache capacity");
    }
  }

  get size(): number { return this.entries.size; }

  /** Avoid displacing a pending hit during a sequential scan larger than
   * the cache. Keep the original file order and recheck every fingerprint. */
  startScan(files: readonly { file: string }[]): (file: string, parse: () => Promise<T>) => Promise<T> {
    const pending = new Set<string>();
    for (const { file } of files) {
      const key = path.resolve(file);
      if (this.entries.has(key)) pending.add(key);
    }
    return (file, parse) => this.lookup(file, parse, pending);
  }

  get(filePath: string, parse: () => Promise<T>): Promise<T> {
    return this.lookup(filePath, parse);
  }

  private async lookup(filePath: string, parse: () => Promise<T>, pending?: Set<string>): Promise<T> {
    const resolved = path.resolve(filePath);
    pending?.delete(resolved);
    const fingerprint = await fileFingerprint(resolved);
    if (fingerprint === null) { this.remove(resolved); return parse(); }
    const existing = this.entries.get(resolved);
    if (existing?.fingerprint === fingerprint) {
      this.entries.delete(resolved); this.entries.set(resolved, existing);
      return existing.value;
    }

    this.remove(resolved);
    const value = await parse();
    const items = Math.max(1, this.sizeOf(value));
    if (items > this.maxItems) return value;
    // Another asynchronous parse may have completed for the same file meanwhile.
    this.remove(resolved);
    while (this.entries.size >= this.maxEntries || this.items + items > this.maxItems) {
      const oldest = this.entries.keys().next().value!;
      if (pending?.has(oldest)) return value;
      this.remove(oldest);
    }
    this.entries.set(resolved, { fingerprint, value, items }); this.items += items;
    return value;
  }

  clear(): void {
    this.entries.clear();
    this.items = 0;
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (entry) this.items -= entry.items;
    this.entries.delete(key);
  }
}

async function fileFingerprint(filePath: string): Promise<string | null> {
  try {
    const stat = await fs.stat(filePath);
    return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return null;
  }
}

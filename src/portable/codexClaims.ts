import { createHash } from "node:crypto";
import type { CodexTokenEvent, StrictCodexReaderDependencies } from "../pricing/codex-log-reader";
import { fromCodexEvents } from "./eventAdapters";
import { portableIngestSourceKey } from "./ingestState";
import type { PortableIngestState, PortableUsageEvent as Event } from "./types";

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function signature(event: Event) {
  // A corrected counter with the same ordinal must remain eligible.
  return event.id + digest(JSON.stringify([event.inputTokens, event.cacheReadTokens, event.cacheCreationTokens,
    event.outputTokens, event.reasoningOutputTokens])).slice(0, 32);
}

/** A child may have been committed when its parent was missing. Preserve that
 * first owner across later imports. These digests belong to the local index,
 * never to portable usage records or exports. */
export class CodexClaims {
  private readonly threads = new Set<string>();
  private readonly pending = new Map<string, string>();
  private readonly replayed: Array<{ key: string; copy: Event; original?: Event }> = [];
  private readonly excluded = new Set<string>();
  private readonly ids = new Set<string>();
  private readonly additions = new Map<string, string[]>();
  private current = "";
  private parent?: string;

  constructor(private readonly previous: PortableIngestState) {
    for (const record of Object.values(previous.sources)) {
      for (const item of record.codexSuppressed ?? []) this.remember(item);
    }
  }

  private remember(item: string): void {
    this.excluded.add(item);
    this.ids.add(item.slice(0, 64));
  }

  hooks(): StrictCodexReaderDependencies {
    return {
      onRollout: (ref, thread, parent) => {
        this.current = portableIngestSourceKey("codex", ref.file);
        this.parent = parent && digest(parent);
        if (thread) this.threads.add(digest(thread));
      },
      onUncertainFork: () => {
        if (this.parent) this.pending.set(this.current, this.parent);
      },
      onReplay: (copy: CodexTokenEvent, original?: CodexTokenEvent) => {
        this.replayed.push({
          key: this.current, copy: fromCodexEvents([copy])[0],
          original: original && fromCodexEvents([original])[0],
        });
      },
    };
  }

  childrenToRecheck(): string[] {
    const keys: string[] = [];
    for (const [key, record] of Object.entries(this.previous.sources)) {
      if (record.active && record.codexParentKey && this.threads.has(record.codexParentKey)) keys.push(key);
    }
    return keys;
  }

  resolve(successful: ReadonlyMap<string, Event[]>): void {
    if (!this.replayed.length) return;
    const wanted = new Set(this.replayed.map(pair => pair.copy.id));
    const committed = new Set<string>();
    for (const source of Object.values(this.previous.sources)) {
      if (source.provider !== "codex") continue;
      for (const id of source.eventIds ?? []) if (wanted.has(id)) committed.add(id);
    }
    for (const { key, copy, original } of this.replayed) {
      if (!successful.has(key) || copy.id === original?.id) continue;
      const item = signature(original && committed.has(copy.id) ? original : copy);
      if (this.excluded.has(item)) continue;
      this.remember(item);
      const additions = this.additions.get(key) ?? [];
      additions.push(item);
      this.additions.set(key, additions);
    }
  }

  includes(event: Event): boolean {
    return !this.ids.has(event.id) || !this.excluded.has(signature(event));
  }

  state(key: string) {
    const parent = this.pending.get(key);
    const claims = [...this.previous.sources[key]?.codexSuppressed ?? [], ...this.additions.get(key) ?? []];
    return {
      ...(parent ? { codexParentKey: parent } : {}),
      ...(claims.length ? { codexSuppressed: claims } : {}),
    };
  }
}

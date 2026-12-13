import { describe, expect, it } from "vitest";
import type { UsageSnapshot } from "../src/providers/types";
import { UsageStore } from "../src/usage/usageStore";

function snap(provider: string): UsageSnapshot {
  return {
    provider,
    status: "stale",
    windows: [{ name: "fiveHour", usedPercent: 12 }],
    updatedAt: "2026-05-26T10:00:00.000Z",
  };
}

describe("UsageStore", () => {
  it("keeps the original reading across retries until recovery", () => {
    const reading = { ...snap("codex"), status: "ok" as const };
    const store = new UsageStore([reading]);
    for (const minute of [10, 20]) {
      const updatedAt = `2026-05-26T10:${minute}:00.000Z`;
      store.update([{ provider: "codex", status: "error", windows: [], updatedAt }]);
      expect(store.get("codex")).toMatchObject({
        status: "stale", updatedAt, measuredAt: reading.updatedAt, windows: reading.windows,
      });
    }
    const fresh = { ...reading, updatedAt: "2026-05-26T11:00:00.000Z" };
    store.update([fresh]);
    expect(store.get("codex")).toEqual(fresh);
  });

  it("never carries readings across sign-out or a different account", () => {
    for (const failure of [
      { status: "not_authenticated" as const },
      { status: "error" as const, identity: { accountId: "second" } },
    ]) {
      const store = new UsageStore([{ ...snap("codex"), identity: { accountId: "first" } }]);
      store.update([{ ...snap("codex"), ...failure, windows: [] }]);
      expect(store.get("codex")?.windows).toEqual([]);
    }
  });

  it("can be initialized with cached snapshots", () => {
    const store = new UsageStore([snap("codex"), snap("claude")]);

    expect(store.getAll().map((snapshot) => snapshot.provider)).toEqual(["claude", "codex"]);
    expect(store.get("claude")?.windows[0].usedPercent).toBe(12);
  });
});

import { childTimeout, waitForSignal } from "./processBarrier";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PortableUsageStore } from "../../src/portable/usageStore";
import type { PortableUsageEvent } from "../../src/portable/types";

const rootDir = process.env.QUOTABAR_PORTABLE_CHILD_ROOT;
const childId = process.env.QUOTABAR_PORTABLE_CHILD_ID;

describe.runIf(Boolean(rootDir && childId))("portable usage store child fixture", () => {
  it("upserts one event after the parent barrier", { timeout: childTimeout }, async () => {
    const root = rootDir as string;
    const id = childId as string;
    await writeFile(path.join(root, `ready-${id}`), "ready", "utf8");
    const signal = path.join(root, "child-go");
    await waitForSignal(signal);
    const startAt = Number(await readFile(signal, "utf8"));
    expect(Number.isSafeInteger(startAt) && startAt > 0).toBe(true);
    while (Date.now() < startAt) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    await expect(new PortableUsageStore(root).upsert([event(id)])).resolves.toEqual({
      inserted: 1,
      existing: 0,
    });
  });
});

function event(id: string): PortableUsageEvent {
  return {
    schemaVersion: 1,
    id,
    provider: "claude",
    occurredAt: id === "process-a" ? "2026-07-01T00:00:00.000Z" : "2026-07-02T00:00:00.000Z",
    model: "claude-sonnet-4",
    sessionKey: `session-${id}`,
    source: "claude-log",
    synthetic: false,
    inputTokens: 1,
    outputTokens: 2,
    cacheCreationTokens: 3,
    cacheReadTokens: 4,
    reasoningOutputTokens: 0,
  };
}

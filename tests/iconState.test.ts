import { describe, expect, it } from "vitest";
import { buildIconState } from "../src/icon/iconState";
import type { UsageSnapshot } from "../src/providers/types";

function snap(
  provider: string,
  status: UsageSnapshot["status"] = "ok",
  windows: { name: string; usedPercent?: number }[] = []
): UsageSnapshot {
  return {
    provider,
    status,
    windows: windows as UsageSnapshot["windows"],
    updatedAt: "2024-01-01T00:00:00.000Z",
  };
}

describe("buildIconState", () => {
  it("returns codex bar with usedPercent from fiveHour window", () => {
    const state = buildIconState([snap("codex", "ok", [{ name: "fiveHour", usedPercent: 75 }])]);
    expect(state.bars).toEqual([{ provider: "codex", usedPercent: 75, isStale: false }]);
  });

  it("returns claude bar with usedPercent from fiveHour window", () => {
    const state = buildIconState([snap("claude", "ok", [{ name: "fiveHour", usedPercent: 50 }])]);
    expect(state.bars).toEqual([{ provider: "claude", usedPercent: 50, isStale: false }]);
  });

  it("returns bar with isStale=true for stale provider", () => {
    const state = buildIconState([snap("codex", "stale", [{ name: "fiveHour", usedPercent: 90 }])]);
    expect(state.bars).toEqual([{ provider: "codex", usedPercent: 90, isStale: true }]);
  });

  it("returns undefined for not_authenticated provider", () => {
    const state = buildIconState([snap("codex", "not_authenticated")]);
    expect(state.bars).toEqual([]);
  });

  it("returns undefined for error provider", () => {
    const state = buildIconState([snap("codex", "error")]);
    expect(state.bars).toEqual([]);
  });

  it("returns usedPercent=undefined when fiveHour window exists but has no usedPercent", () => {
    const state = buildIconState([snap("codex", "ok", [{ name: "fiveHour" }])]);
    expect(state.bars).toEqual([{ provider: "codex", usedPercent: undefined, isStale: false }]);
  });

  it("falls back to the weekly window when no fiveHour window is present", () => {
    const state = buildIconState([snap("codex", "ok", [{ name: "weekly", usedPercent: 30 }])]);
    expect(state.bars).toEqual([{ provider: "codex", usedPercent: 30, isStale: false }]);
  });

  it("shows a more restrictive weekly window even when a five-hour window exists", () => {
    const state = buildIconState([snap("codex", "ok", [
      { name: "fiveHour", usedPercent: 25 },
      { name: "weekly", usedPercent: 80 },
    ])]);
    expect(state.bars).toEqual([{ provider: "codex", usedPercent: 80, isStale: false }]);
  });

  it("sets hasError=true when any snapshot is stale", () => {
    const state = buildIconState([snap("codex", "ok"), snap("claude", "stale")]);
    expect(state.hasError).toBe(true);
  });

  it("sets hasError=true when any snapshot has error status", () => {
    const state = buildIconState([snap("codex", "ok"), snap("claude", "error")]);
    expect(state.hasError).toBe(true);
  });

  it("sets hasError=false when no stale snapshots", () => {
    const state = buildIconState([snap("codex", "ok"), snap("claude", "ok")]);
    expect(state.hasError).toBe(false);
  });

  it("returns all undefined bars for empty snapshot list", () => {
    const state = buildIconState([]);
    expect(state.bars).toEqual([]);
    expect(state.hasError).toBe(false);
  });

  it("handles both providers active simultaneously", () => {
    const state = buildIconState([
      snap("codex", "ok", [{ name: "fiveHour", usedPercent: 100 }]),
      snap("claude", "ok", [{ name: "fiveHour", usedPercent: 50 }]),
    ], ["codex", "claude"]);
    expect(state.bars).toEqual([
      { provider: "codex", usedPercent: 100, isStale: false },
      { provider: "claude", usedPercent: 50, isStale: false },
    ]);
    expect(state.hasError).toBe(false);
  });

  it("orders bars from the configured provider order", () => {
    const snapshots = [
      snap("claude", "ok", [{ name: "fiveHour", usedPercent: 50 }]),
      snap("codex", "ok", [{ name: "fiveHour", usedPercent: 75 }]),
    ];

    expect(buildIconState(snapshots, ["codex", "claude"]).bars.map((bar) => bar.provider))
      .toEqual(["codex", "claude"]);
    expect(buildIconState(snapshots, ["claude", "codex"]).bars.map((bar) => bar.provider))
      .toEqual(["claude", "codex"]);
  });
});

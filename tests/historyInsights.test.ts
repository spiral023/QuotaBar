import type { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HistoryInsights } from "../src/main/historyInsights";
import { validIpcArguments } from "../src/shared/ipcContract";

const workers: Array<EventEmitter & { terminate: ReturnType<typeof vi.fn> }> = [];
const start = vi.fn();
vi.mock("node:worker_threads", async importOriginal => {
  const { EventEmitter } = await import("node:events");
  return {
    ...await importOriginal<typeof import("node:worker_threads")>(),
    Worker: class extends EventEmitter {
      constructor() { super(); start(); workers.push(this); }
      terminate = vi.fn(async () => 0);
      unref() {}
    },
  };
});

const filter = { provider: "codex", timezone: "Europe/Vienna", since: "2026-03-29", until: "2026-03-30" } as const;
const request = { kind: "turns" as const, codexHomes: [], filter };
const progress = { processed: 1, total: 3, samples: 0 };

afterEach(() => {
  vi.useRealTimers();
  workers.length = 0;
  start.mockReset();
});

describe("on-demand history analysis", () => {
  it("keeps startup diagnostics private and stops when the sender disappears during progress", async () => {
    const insights = new HistoryInsights();
    start.mockImplementationOnce(() => { throw new Error("private diagnostic"); });
    await expect(insights.run(request)).resolves.toEqual({ status: "failed" });
    const result = insights.run(request, () => { throw new Error("sender closed"); });
    workers[0].emit("message", { progress });
    await expect(result).resolves.toEqual({ status: "cancelled" });
    expect(workers[0].terminate).toHaveBeenCalledTimes(1);
  });

  it("only lets the latest worker publish results or progress and terminates both", async () => {
    const insights = new HistoryInsights();
    const update = vi.fn();
    const early = insights.run(request, update);
    workers[0].emit("message", { progress });
    const next = insights.run({ kind: "prices", scenario: "original", filter }, update);
    await expect(early).resolves.toEqual({ status: "cancelled" });
    workers[0].emit("message", { progress });
    workers[0].emit("message", { rows: ["obsolete"] });
    workers[0].emit("exit", 1);
    workers[1].emit("message", { rows: [] });
    workers[1].emit("exit", 0);
    await expect(next).resolves.toEqual({ rows: [] });
    expect(update).toHaveBeenCalledExactlyOnceWith(progress);
    insights.cancel();
    for (const worker of workers) expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it.each(["error", "exit", "cancel"])("handles %s without forwarding private worker diagnostics", async signal => {
    const insights = new HistoryInsights();
    const result = insights.run(request);
    workers[0].terminate.mockRejectedValueOnce(new Error("private diagnostic"));
    if (signal === "cancel") insights.cancel();
    else workers[0].emit(signal, signal === "exit" ? 1 : new Error("private diagnostic"));
    await expect(result).resolves.toEqual({ status: signal === "cancel" ? "cancelled" : "failed" });
    insights.cancel();
    expect(workers[0].terminate).toHaveBeenCalledTimes(1);
  });

  it("refreshes the inactivity timeout on progress and releases a stalled worker", async () => {
    vi.useFakeTimers();
    const insights = new HistoryInsights();
    const result = insights.run(request);
    vi.advanceTimersByTime(540_000);
    workers[0].emit("message", { progress });
    vi.advanceTimersByTime(540_000);
    expect(workers[0].terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    await expect(result).resolves.toEqual({ status: "failed" });
    expect(workers[0].terminate).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects renderer-supplied paths, invalid dates, zones, scenarios and unwanted parameters", () => {
    const accepts = (fields: object) => validIpcArguments("reports:insights", [{ ...filter, kind: "turns", ...fields }]);
    expect(accepts({ projectLabel: "Project 1" })).toBe(true);
    for (const scenario of ["original", "bundled", "standard"]) expect(accepts({ kind: "prices", scenario })).toBe(true);
    for (const bad of [{ kind: "prices" }, { kind: "prices", scenario: "custom" }, { kind: "other" },
      { scenario: "standard" }, { codexHomes: [] }, { projectName: "api" }, { directory: "." }, { provider: "other" },
      { timezone: "Nowhere" }, { since: "2026-02-29" }, { until: "2026-03-28" }, { projectLabel: "" }]) {
      expect(accepts(bad)).toBe(false);
    }
    expect(validIpcArguments("reports:cancel-insights", [])).toBe(true);
    expect(validIpcArguments("reports:cancel-insights", [{}])).toBe(false);
    const rename = (edit: object) => validIpcArguments("reports:rename-project", [{ label: "api", alias: "Dev", ...edit }]);
    expect(rename({})).toBe(true);
    expect(rename({ alias: "" })).toBe(true);
    for (const bad of [{ label: "" }, { alias: "C:/private" }, { file: "whatever" }, { label: "x".repeat(513) }]) {
      expect(rename(bad)).toBe(false);
    }
  });
});

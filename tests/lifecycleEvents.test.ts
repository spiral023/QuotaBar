import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { powerMonitor } from "electron";
import { registerLifecycleEvents } from "../src/main/lifecycleEvents";

vi.mock("electron", async () => ({ powerMonitor: new (await import("node:events")).EventEmitter() }));
vi.mock("../src/main/logging", () => ({ log: { info: vi.fn() } }));

const power: EventEmitter = powerMonitor;

afterEach(() => {
  power.removeAllListeners();
  vi.useRealTimers();
});

describe("resume refresh lifecycle", () => {
  it("cancels the pending wake-up refresh and detaches power events at shutdown", () => {
    vi.useFakeTimers();
    const recorder = { write: vi.fn() };
    const onResume = vi.fn();
    const refresh = vi.fn();
    const dispose = registerLifecycleEvents({ recorder, onResume, refresh });
    power.emit("suspend");
    vi.advanceTimersByTime(300_000);
    power.emit("resume");
    expect(onResume).toHaveBeenCalledWith(300);
    expect(refresh).not.toHaveBeenCalled();
    dispose();
    dispose();
    expect(vi.getTimerCount()).toBe(0);
    for (const event of ["suspend", "resume", "lock-screen", "unlock-screen"]) power.emit(event);
    vi.advanceTimersByTime(8_000);
    expect(refresh).not.toHaveBeenCalled();
    expect(recorder.write).toHaveBeenCalledTimes(2);
  });

  it("preserves immediate refresh after short sleep and one delayed refresh after long sleep", () => {
    vi.useFakeTimers();
    const refresh = vi.fn();
    const dispose = registerLifecycleEvents({ recorder: { write: vi.fn() }, onResume: vi.fn(), refresh });
    power.emit("suspend");
    vi.advanceTimersByTime(60_000);
    power.emit("resume");
    expect(refresh).toHaveBeenCalledOnce();
    power.emit("suspend");
    vi.advanceTimersByTime(61_000);
    power.emit("resume");
    vi.advanceTimersByTime(7_999);
    expect(refresh).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    dispose();
  });
});

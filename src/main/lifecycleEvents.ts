import { powerMonitor } from "electron";
import type { DebugRecorder } from "./debugRecorder";
import { log } from "./logging";

export interface LifecycleDeps {
  recorder: Pick<DebugRecorder, "write">;
  onResume: (sleepSeconds: number) => void;
  refresh: () => void;
}

/** Notify the tray immediately. After a long sleep, give DNS time to recover. */
export function registerLifecycleEvents(deps: LifecycleDeps): () => void {
  let suspendedAt: number | null = null;
  let wakeTimer: NodeJS.Timeout | undefined;

  function suspend(): void {
    clearTimeout(wakeTimer);
    suspendedAt = Date.now();
    deps.recorder.write({ kind: "system.suspend" });
    log.info("system suspend");
  }

  function resume(): void {
    clearTimeout(wakeTimer);
    const sleepSeconds = suspendedAt !== null ? Math.round((Date.now() - suspendedAt) / 1000) : 0;
    suspendedAt = null;
    deps.recorder.write({ kind: "system.resume", sleepSeconds });
    log.info(`system resume after ${sleepSeconds}s`);
    deps.onResume(sleepSeconds);
    if (sleepSeconds > 60) {
      wakeTimer = setTimeout(deps.refresh, 8_000);
      wakeTimer.unref();
    } else {
      deps.refresh();
    }
  }

  const lock = () => deps.recorder.write({ kind: "system.lock" });
  const unlock = () => deps.recorder.write({ kind: "system.unlock" });
  powerMonitor.on("suspend", suspend);
  powerMonitor.on("resume", resume);
  powerMonitor.on("lock-screen", lock);
  powerMonitor.on("unlock-screen", unlock);

  return () => {
    clearTimeout(wakeTimer);
    powerMonitor.removeListener("suspend", suspend);
    powerMonitor.removeListener("resume", resume);
    powerMonitor.removeListener("lock-screen", lock);
    powerMonitor.removeListener("unlock-screen", unlock);
  };
}

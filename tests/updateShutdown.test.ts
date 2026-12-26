import { readdir, readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { getAppConfigDir, getLogPath } from "../src/config/paths";
import { flushLogging, log } from "../src/main/logging";
import { createShutdownDrain } from "../src/main/shutdown";
import * as appData from "../src/portable/appDataLock";

it("never reacquires the app lock for updater messages after the final shutdown drain", async () => {
  const lock = vi.spyOn(appData, "withAppDataLock");
  const drain = createShutdownDrain({
    stopRefresh: async () => {},
    stopIngestion: async () => {},
    flushNotifications: async () => {},
    flushRecorder: async () => { log.info("last accepted message"); },
    warn: vi.fn(),
  });
  try {
    await drain();
    expect(lock).toHaveBeenCalled();
    expect(await readFile(getLogPath(), "utf8")).toContain("last accepted message");
    expect(await readdir(getAppConfigDir())).not.toContain(".portable-store.lock");

    // electron-updater logs from the final quit event after before-quit has drained.
    lock.mockClear();
    log.info("late updater message");
    await flushLogging();
    expect(lock).not.toHaveBeenCalled();
    expect(await readdir(getAppConfigDir())).not.toContain(".portable-store.lock");
  } finally {
    lock.mockRestore();
  }
});

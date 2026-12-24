import { access } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Allow for skew between two Vitest launches, then leave time for store I/O
// and for both runners to shut down before the parent test times out.
export const childTimeout = 60_000;
export const parentTimeout = 90_000;

export async function waitForSignal(file: string): Promise<void> {
  const deadline = performance.now() + 30_000;
  while (performance.now() < deadline) {
    try {
      await access(file);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await delay(20);
  }
  throw new Error(`Timed out waiting for process signal: ${basename(file)}`);
}

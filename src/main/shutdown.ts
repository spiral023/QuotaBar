import { closeLogging } from "./logging";

export interface ShutdownDrainDependencies {
  stopRefresh(): Promise<void>;
  stopIngestion(): Promise<void>;
  flushNotifications(): Promise<void>;
  flushRecorder(): Promise<void>;
  closeLogging?(): Promise<void>;
  warn(message: string): void;
}

export function createShutdownDrain(dependencies: ShutdownDrainDependencies): () => Promise<void> {
  let pending: Promise<void> | undefined;
  return () => {
    pending ??= drain(dependencies);
    return pending;
  };
}

async function drain(dependencies: ShutdownDrainDependencies): Promise<void> {
  async function attempt(action: () => Promise<void>, warning: string): Promise<void> {
    try {
      await action();
    } catch {
      dependencies.warn(warning);
    }
  }

  // Close both sources of new work before waiting on either one's disk writes.
  await Promise.all([
    attempt(() => dependencies.stopRefresh(), "Quota refresh shutdown failed"),
    attempt(() => dependencies.stopIngestion(), "Portable ingestion shutdown failed"),
  ]);
  await attempt(() => dependencies.flushNotifications(), "Notification persistence flush failed during shutdown");
  await attempt(() => dependencies.flushRecorder(), "Debug recorder flush failed during shutdown");
  await (dependencies.closeLogging ?? closeLogging)();
}

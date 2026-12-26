import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { threadId as currentThreadId } from "node:worker_threads";
import { renameWithRetry, writeFileAtomic } from "../shared/atomicFile";

const LOCK_DIRECTORY = ".portable-store.lock";
const INGESTION_LOCK_DIRECTORY = ".portable-ingestion.lock";
const MIGRATION_LOCK_DIRECTORY = ".portable-migration.lock";
const OWNER_FILE = "owner.json";
const HEARTBEAT_INTERVAL_MS = 1_000;
const STALE_HEARTBEAT_MS = 2 * 60 * 1_000;
/**
 * A live PID's stale heartbeat must stay unchanged this long while we wait
 * before the lock is reclaimed. After standby the wall clock jumps, so a
 * healthy owner briefly looks stale until its next 1 s heartbeat lands.
 */
const STALE_CONFIRM_MS = 5 * HEARTBEAT_INTERVAL_MS;
const LOCK_DIRECTORIES = [LOCK_DIRECTORY, INGESTION_LOCK_DIRECTORY, MIGRATION_LOCK_DIRECTORY] as const;
const LOCK_WAIT_MS = 30_000;
const RETRY_MS = 25;

/**
 * Older updaters could exit after mkdir but before the first owner write.
 * The normal two-minute stale threshold exceeds the startup lock timeout.
 * Only NSIS relaunch uses this path. Never remove an owner or a pending write.
 */
export async function recoverEmptyUpdateLock(appDir: string): Promise<void> {
  const directory = path.join(appDir, LOCK_DIRECTORY);
  try {
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) return;
    const age = Date.now() - info.mtimeMs;
    if (age < STALE_CONFIRM_MS) {
      // On fast installs allow a concurrent writer to finish publishing its owner.
      if (age < 0 || (await fs.readdir(directory)).length) return;
      await delay(STALE_CONFIRM_MS - age);
    }
    // A competing writer may have replaced even an already old directory.
    const current = await fs.lstat(directory);
    if (!current.isDirectory() || current.isSymbolicLink() || current.ino !== info.ino ||
        current.birthtimeMs !== info.birthtimeMs || current.mtimeMs !== info.mtimeMs) return;
    // Non-recursive rmdir also fails if an owner appears after the check.
    await fs.rmdir(directory);
  } catch {
    // Missing, occupied or inaccessible: leave arbitration to normal lock acquisition.
  }
}

interface LockOwner {
  token: string;
  pid: number;
  /** worker_threads id of the owning thread (0 = main thread); absent in older owner files. */
  threadId?: number;
  createdAt: string;
  heartbeatAt: string;
}

interface HeldLock {
  directory: string;
  ownerPath: string;
  owner: LockOwner;
  heartbeat: ReturnType<typeof setInterval>;
  heartbeatWork: Promise<void>;
  firstHeartbeatError?: unknown;
  runtime: RootLockRuntime;
}

export type RootLockFileSystem = Pick<
  typeof fs,
  "lstat" | "mkdir" | "readFile" | "readdir" | "rename" | "rmdir" | "unlink" | "writeFile"
>;

export interface PortableRootLockDependencies {
  fileSystem?: RootLockFileSystem;
  isPidAlive?: (pid: number) => boolean;
  lockWaitMs?: number;
  now?: () => number;
  retryMs?: number;
  wait?: (milliseconds: number) => Promise<void>;
}

interface RootLockRuntime {
  fileSystem: RootLockFileSystem;
  isPidAlive: (pid: number) => boolean;
  lockWaitMs: number;
  now: () => number;
  retryMs: number;
  wait: (milliseconds: number) => Promise<void>;
}

/**
 * Coordinates QuotaBar store operations across processes on one machine and one local filesystem.
 * The app-owned root directory is trusted. This is API-level crash recovery, not power-loss durability.
 */
export async function withPortableRootLock<T>(
  rootDir: string,
  operation: () => Promise<T>,
  dependencies: PortableRootLockDependencies = {},
): Promise<T> {
  return withNamedPortableRootLock(rootDir, LOCK_DIRECTORY, operation, dependencies);
}

export async function withNamedPortableRootLock<T>(
  rootDir: string,
  lockDirectory: ".portable-store.lock" | ".portable-ingestion.lock" | ".portable-migration.lock",
  operation: () => Promise<T>,
  dependencies: PortableRootLockDependencies = {},
): Promise<T> {
  if (lockDirectory !== LOCK_DIRECTORY
    && lockDirectory !== INGESTION_LOCK_DIRECTORY
    && lockDirectory !== MIGRATION_LOCK_DIRECTORY) {
    throw new Error("Unsupported portable lock name");
  }
  const held = await acquire(rootDir, lockDirectory, createRuntime(dependencies));
  let result!: T;
  let operationFailed = false;
  let operationError: unknown;
  try {
    result = await operation();
  } catch (error) {
    operationFailed = true;
    operationError = error;
  }
  try {
    await release(held);
  } catch (error) {
    const releaseError = attachDiagnosticCause(error, held.firstHeartbeatError);
    if (!operationFailed) {
      throw new Error("Portable store operation committed but lock cleanup failed", { cause: error });
    }
    operationError = attachDiagnosticCause(operationError, releaseError);
  }
  if (operationFailed) throw attachDiagnosticCause(operationError, held.firstHeartbeatError);
  return result;
}

async function acquire(rootDir: string, lockDirectory: string, runtime: RootLockRuntime): Promise<HeldLock> {
  await runtime.fileSystem.mkdir(rootDir, { recursive: true });
  const directory = path.join(rootDir, lockDirectory);
  const deadline = runtime.now() + runtime.lockWaitMs;
  const observed = new Map<string, HeartbeatObservation>();
  while (true) {
    const owner = newOwner(runtime);
    try {
      await runtime.fileSystem.mkdir(directory);
      const ownerPath = path.join(directory, OWNER_FILE);
      try {
        await writeOwner(ownerPath, owner, runtime);
      } catch (error) {
        await removeOwnedDirectory(directory, owner.token, runtime);
        throw error;
      }
      const held: HeldLock = {
        directory,
        ownerPath,
        owner,
        heartbeat: undefined as unknown as ReturnType<typeof setInterval>,
        heartbeatWork: Promise.resolve(),
        runtime,
      };
      held.heartbeat = setInterval(() => {
        held.heartbeatWork = held.heartbeatWork.then(async () => {
          const current = await readOwner(held.ownerPath, runtime);
          if (!current || current.token !== held.owner.token) return;
          held.owner = { ...held.owner, heartbeatAt: new Date(runtime.now()).toISOString() };
          await writeOwner(held.ownerPath, held.owner, runtime);
        }).catch((error: unknown) => {
          held.firstHeartbeatError ??= error;
        });
      }, HEARTBEAT_INTERVAL_MS);
      held.heartbeat.unref();
      return held;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      await reclaimIfAbandoned(directory, runtime, observed);
      if (runtime.now() >= deadline) {
        throw Object.assign(new Error("Timed out waiting for portable store lock", { cause: error }), { code: "ETIMEDOUT" });
      }
      await runtime.wait(runtime.retryMs);
    }
  }
}

async function release(held: HeldLock): Promise<void> {
  const { runtime } = held;
  clearInterval(held.heartbeat);
  await held.heartbeatWork.catch(() => undefined);
  const current = await readOwner(held.ownerPath, runtime);
  if (!current || current.token !== held.owner.token) {
    throw new Error("Portable store lock ownership changed before release");
  }
  const released = `${held.directory}.released.${held.owner.token}`;
  try {
    await replaceWithRetry(held.directory, released, runtime);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  await removeKnownLockDirectory(released, runtime).catch(() => undefined);
}

interface HeartbeatObservation {
  heartbeatAt: string;
  firstSeenAt: number;
}

async function reclaimIfAbandoned(
  directory: string,
  runtime: RootLockRuntime,
  observed: Map<string, HeartbeatObservation>,
): Promise<void> {
  const ownerPath = path.join(directory, OWNER_FILE);
  const owner = await readOwner(ownerPath, runtime);
  if (owner) {
    // A live PID alone does not prove a live owner: a terminated worker thread
    // shares the app's PID, and a crashed owner's PID can be reused. Its
    // heartbeat (every second) does, so a heartbeat that is stale and stays
    // unchanged while we watch marks the lock as abandoned.
    if (runtime.isPidAlive(owner.pid) && !heartbeatAbandoned(owner, runtime, observed)) return;
    const confirmed = await readOwner(ownerPath, runtime);
    if (!confirmed || confirmed.token !== owner.token || confirmed.heartbeatAt !== owner.heartbeatAt) return;
  } else {
    let info;
    try {
      try {
        info = await runtime.fileSystem.lstat(ownerPath);
      } catch (error) {
        if (!isMissing(error)) throw error;
        info = await runtime.fileSystem.lstat(directory);
      }
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    if (runtime.now() - info.mtimeMs <= STALE_HEARTBEAT_MS) return;
    if (await readOwner(ownerPath, runtime)) return;
  }

  const abandoned = `${directory}.abandoned.${randomUUID()}`;
  try {
    await runtime.fileSystem.rename(directory, abandoned);
  } catch (error) {
    if (isMissing(error) || (error as NodeJS.ErrnoException)?.code === "EACCES"
      || (error as NodeJS.ErrnoException)?.code === "EPERM") return;
    throw error;
  }
  await removeKnownLockDirectory(abandoned, runtime);
}

async function writeOwner(ownerPath: string, owner: LockOwner, runtime: RootLockRuntime): Promise<void> {
  // The temp name must match the `owner.<token>.tmp` pattern removeKnownLockDirectory accepts.
  await writeFileAtomic(ownerPath, `${JSON.stringify(owner)}\n`, {
    temporaryPath: path.join(path.dirname(ownerPath), `owner.${owner.token}.tmp`),
    fileSystem: runtime.fileSystem,
    wait: runtime.wait,
  });
}

function replaceWithRetry(from: string, to: string, runtime: RootLockRuntime): Promise<void> {
  return renameWithRetry(from, to, { rename: (source, target) => runtime.fileSystem.rename(source, target), wait: runtime.wait });
}

async function readOwner(ownerPath: string, runtime: RootLockRuntime): Promise<LockOwner | undefined> {
  try {
    const parsed: unknown = JSON.parse(await runtime.fileSystem.readFile(ownerPath, "utf8"));
    if (!parsed || typeof parsed !== "object") return undefined;
    const owner = parsed as Record<string, unknown>;
    if (typeof owner.token !== "string" || !Number.isSafeInteger(owner.pid) || (owner.pid as number) <= 0
      || typeof owner.createdAt !== "string" || !Number.isFinite(Date.parse(owner.createdAt))
      || typeof owner.heartbeatAt !== "string" || !Number.isFinite(Date.parse(owner.heartbeatAt))) return undefined;
    return {
      token: owner.token,
      pid: owner.pid as number,
      ...(Number.isSafeInteger(owner.threadId) && (owner.threadId as number) >= 0
        ? { threadId: owner.threadId as number }
        : {}),
      createdAt: owner.createdAt,
      heartbeatAt: owner.heartbeatAt,
    };
  } catch (error) {
    if (isMissing(error) || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function removeOwnedDirectory(directory: string, token: string, runtime: RootLockRuntime): Promise<void> {
  const ownerPath = path.join(directory, OWNER_FILE);
  const owner = await readOwner(ownerPath, runtime);
  if (owner && owner.token !== token) return;
  await removeKnownLockDirectory(directory, runtime);
}

async function removeKnownLockDirectory(directory: string, runtime: RootLockRuntime): Promise<void> {
  let entries;
  try {
    entries = await runtime.fileSystem.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile() || (entry.name !== OWNER_FILE && !/^owner\.[0-9a-f-]+\.tmp$/i.test(entry.name))) return;
  }
  for (const entry of entries) await runtime.fileSystem.unlink(path.join(directory, entry.name));
  await runtime.fileSystem.rmdir(directory);
}

function heartbeatAbandoned(owner: LockOwner, runtime: RootLockRuntime, observed: Map<string, HeartbeatObservation>): boolean {
  const now = runtime.now();
  if (now - Date.parse(owner.heartbeatAt) <= STALE_HEARTBEAT_MS) return false;
  const previous = observed.get(owner.token);
  if (!previous || previous.heartbeatAt !== owner.heartbeatAt) {
    observed.set(owner.token, { heartbeatAt: owner.heartbeatAt, firstSeenAt: now });
    return false;
  }
  return now - previous.firstSeenAt >= STALE_CONFIRM_MS;
}

/**
 * Frees every lock under `rootDirs` that a now-terminated worker thread of
 * this process held. Call only after the thread's "exit" event, when it can
 * no longer touch the store; locks of other threads or processes are kept.
 */
export async function releaseLocksOfExitedThread(
  rootDirs: readonly string[],
  threadId: number,
  dependencies: PortableRootLockDependencies = {},
): Promise<number> {
  if (threadId === currentThreadId) throw new Error("Cannot release locks of the calling thread");
  const runtime = createRuntime(dependencies);
  let released = 0;
  for (const rootDir of rootDirs) {
    for (const name of LOCK_DIRECTORIES) {
      const directory = path.join(rootDir, name);
      const owner = await readOwner(path.join(directory, OWNER_FILE), runtime);
      if (!owner || owner.pid !== process.pid || owner.threadId !== threadId) continue;
      const abandoned = `${directory}.abandoned.${randomUUID()}`;
      try {
        await renameWithRetry(directory, abandoned, {
          rename: (from, to) => runtime.fileSystem.rename(from, to),
          wait: runtime.wait,
        });
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      await removeKnownLockDirectory(abandoned, runtime);
      released += 1;
    }
  }
  return released;
}

function newOwner(runtime: RootLockRuntime): LockOwner {
  const now = new Date(runtime.now()).toISOString();
  return { token: randomUUID(), pid: process.pid, threadId: currentThreadId, createdAt: now, heartbeatAt: now };
}

function checkPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

function createRuntime(dependencies: PortableRootLockDependencies): RootLockRuntime {
  return {
    fileSystem: dependencies.fileSystem ?? fs,
    isPidAlive: dependencies.isPidAlive ?? checkPidAlive,
    lockWaitMs: dependencies.lockWaitMs ?? LOCK_WAIT_MS,
    now: dependencies.now ?? (() => Date.now()),
    retryMs: dependencies.retryMs ?? RETRY_MS,
    wait: dependencies.wait ?? delay,
  };
}

function attachDiagnosticCause(error: unknown, diagnostic: unknown): unknown {
  if (diagnostic === undefined || !(error instanceof Error)) return error;
  if (error.cause === undefined) {
    Object.defineProperty(error, "cause", { configurable: true, value: diagnostic });
  }
  return error;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

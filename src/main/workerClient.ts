/**
 * Request/response multiplexer over a long-lived worker thread.
 *
 * Keeping the worker alive between requests preserves its module-level
 * caches (e.g. FileParseCache in the JSONL readers), so repeat analytics
 * requests only re-stat files instead of re-parsing the full history.
 */
export interface WorkerLike {
  on(event: "message", listener: (value: unknown) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  postMessage(value: unknown): void;
  unref(): void;
  terminate?(): unknown;
  /** worker_threads id; reported to `onWorkerExit` so its leftovers can be cleaned up. */
  readonly threadId?: number;
}

export interface PersistentWorkerOptions {
  /** Writers must finish their transactions even if a large import takes minutes. */
  timeoutMs: number | null;
  maxPending: number;
  /** Called once the worker thread has fully stopped (its "exit" event). */
  onWorkerExit?: (worker: WorkerLike) => void;
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
  code?: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export class PersistentWorkerClient {
  private worker: WorkerLike | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private closing?: Promise<void>;
  private drained?: () => void;

  constructor(
    private readonly createWorker: () => WorkerLike,
    private readonly options: PersistentWorkerOptions = { timeoutMs: 60_000, maxPending: 16 },
  ) {}

  request(payload: Record<string, unknown>): Promise<unknown> {
    if (this.closing) return Promise.reject(new Error("Worker is closed"));
    if (this.pending.size >= this.options.maxPending) return Promise.reject(new Error("Worker is busy"));
    const worker = this.ensureWorker();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = this.options.timeoutMs === null ? undefined : setTimeout(() => {
        this.failAll(worker, new Error("Analytics worker request timed out"));
        void worker.terminate?.();
      }, this.options.timeoutMs);
      timer?.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        worker.postMessage({ ...payload, id });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): Promise<void> {
    const idle = () => new Promise<void>(resolve => {
      if (!this.pending.size) resolve();
      else this.drained = resolve;
    });
    return this.closing ??= idle().then(async () => { await this.worker?.terminate?.(); });
  }

  private ensureWorker(): WorkerLike {
    if (this.worker) return this.worker;
    const worker = this.createWorker();
    worker.on("message", value => this.handleMessage(worker, value));
    worker.on("error", err => this.failAll(worker, err));
    worker.on("exit", code => {
      this.failAll(worker, new Error(`Worker exited with code ${code}`));
      this.options.onWorkerExit?.(worker);
    });
    worker.unref();
    this.worker = worker;
    return worker;
  }

  private handleMessage(worker: WorkerLike, value: unknown): void {
    if (this.worker !== worker) return;
    if (!value || typeof value !== "object" || !("id" in value) || !("ok" in value)
      || typeof value.id !== "number" || typeof value.ok !== "boolean") return;
    const msg = value as WorkerResponse;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(Object.assign(new Error(msg.error ?? "Worker request failed"), { code: msg.code }));
    if (!this.pending.size) this.drained?.();
  }

  /** Worker died — reject everything in flight and respawn lazily on next request. */
  private failAll(worker: WorkerLike, error: Error): void {
    if (this.worker !== worker) return;
    this.worker = null;
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.drained?.();
  }
}

import { randomUUID } from "node:crypto";
import path from "node:path";
import { renameWithRetry, siblingTemporaryPath, writeFileAtomic } from "../shared/atomicFile";
import type { StoreFileSystem } from "./usageStoreMaintenance";
import { isMissingFile, parseTransaction, sha256, type PendingTransaction } from "./usageStoreFormat";

interface StorePolicy {
  kind: "quota" | "usage";
  validate(transaction: PendingTransaction): void;
  beforeApply?(transaction: PendingTransaction): Promise<void>;
  afterApply?(transaction: PendingTransaction): Promise<void>;
}

/** Both callers hold their own root lock across recovery, planning and commit. */
export class StoreTransaction {
  private readonly marker: string;
  private readonly label: string;

  constructor(private readonly root: string, private readonly fs: StoreFileSystem, private readonly policy: StorePolicy) {
    this.label = policy.kind === "quota" ? "quota" : "store";
    this.marker = path.resolve(root, `pending-${this.label}-transaction.json`);
  }

  async commit(writes: ReadonlyMap<string, string>, removals: readonly string[] = []): Promise<void> {
    if (!writes.size && !removals.length) return;
    const transaction: PendingTransaction = {
      schemaVersion: 1, transactionId: randomUUID(), entries: [],
      remove: removals.map(file => path.relative(this.root, file)),
    };
    const planned = new Map<string, string>();
    for (const [file, contents] of writes) {
      const temporary = siblingTemporaryPath(file);
      planned.set(temporary, contents);
      transaction.entries.push({
        target: path.relative(this.root, file),
        temporary: path.relative(this.root, temporary),
        sha256: sha256(contents),
      });
    }
    this.policy.validate(transaction);
    const staged: string[] = [];
    try {
      for (const [temporary, contents] of planned) {
        await this.fs.mkdir(path.dirname(temporary), { recursive: true });
        try {
          await this.fs.writeFile(temporary, contents, { encoding: "utf8", flag: "wx" });
        } catch (error) {
          // A failed exclusive create can leave partial bytes, but a collision belongs to someone else.
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") staged.push(temporary);
          throw error;
        }
        staged.push(temporary);
      }
      const quota = this.policy.kind === "quota";
      const marker = quota ? { ...transaction, remove: undefined } : transaction;
      await writeFileAtomic(this.marker, JSON.stringify(marker, null, quota ? 0 : 2) + "\n", {
        createParent: true, fileSystem: this.fs,
      });
    } catch (error) {
      for (const file of staged) await this.fs.unlink(file).catch(() => undefined);
      throw error;
    }
    // From here on the durable marker owns every staged file.
    await this.apply(transaction);
  }

  async recover(): Promise<void> {
    const invalid = `Invalid pending portable ${this.label} transaction`;
    let contents: string;
    try {
      if (!(await this.fs.lstat(this.marker)).isFile()) throw new Error(invalid);
      contents = await this.fs.readFile(this.marker, "utf8");
    } catch (error) {
      if (isMissingFile(error)) return;
      throw error;
    }
    let transaction: PendingTransaction;
    try {
      transaction = this.parse(contents);
      this.policy.validate(transaction);
    } catch {
      throw new Error(invalid);
    }
    await this.apply(transaction);
  }

  private parse(contents: string): PendingTransaction {
    const value = JSON.parse(contents);
    // Version 1 quota markers have no removal field. Never enable deletes for them.
    if (this.policy.kind === "quota" && value && typeof value === "object") {
      if ("remove" in value) throw new Error("Unexpected quota removals");
      value.remove = [];
    }
    return parseTransaction(value);
  }

  private resolve(relative: string): string {
    return path.resolve(this.root, relative);
  }

  private async exists(file: string, role: string): Promise<boolean> {
    try {
      if (!(await this.fs.lstat(file)).isFile()) {
        throw new Error(`Portable ${this.label} transaction has a non-file ${role}`);
      }
      return true;
    } catch (error) {
      if (isMissingFile(error)) return false;
      throw error;
    }
  }

  private async apply(transaction: PendingTransaction): Promise<void> {
    const prepared = [];
    const mismatch = `Portable ${this.label} transaction checksum mismatch`;
    // Validate the entire batch before invalidating caches or replacing any file.
    for (const entry of transaction.entries) {
      const target = this.resolve(entry.target);
      const temporary = this.resolve(entry.temporary);
      const committed = await this.exists(target, "target");
      const staged = await this.exists(temporary, "temporary");
      if (!staged && (!committed || sha256(await this.fs.readFile(target)) !== entry.sha256)) {
        throw new Error(`Portable ${this.label} transaction cannot be recovered safely`);
      }
      if (staged && sha256(await this.fs.readFile(temporary)) !== entry.sha256) throw new Error(mismatch);
      prepared.push({ entry, target, temporary, staged });
    }
    const removals = transaction.remove.map(file => this.resolve(file));
    for (const file of removals) await this.exists(file, "removal");
    await this.policy.beforeApply?.(transaction);
    for (const { entry, target, temporary, staged } of prepared) {
      if (staged) await renameWithRetry(temporary, target, { rename: (from, to) => this.fs.rename(from, to) });
      // Quota snapshots retain their post-rename verification. Usage partitions
      // can be tens of MB and have already been verified above.
      if (this.policy.kind === "quota" && sha256(await this.fs.readFile(target)) !== entry.sha256) {
        throw new Error(mismatch);
      }
    }
    for (const file of removals) {
      try {
        if (await this.exists(file, "removal")) await this.fs.unlink(file);
      } catch (error) {
        if (!isMissingFile(error)) throw error;
      }
    }
    try {
      const current = this.parse(await this.fs.readFile(this.marker, "utf8"));
      if (current.transactionId === transaction.transactionId) await this.fs.unlink(this.marker);
    } catch (error) {
      if (!isMissingFile(error) && this.policy.kind === "quota") throw error;
    }
    await this.policy.afterApply?.(transaction);
  }
}

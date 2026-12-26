import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readQuotaSnapshots } from "../src/portable/quotaStore";
import { PortableUsageStore } from "../src/portable/usageStore";

describe.each(["usage", "quota"])("%s store transaction recovery", kind => {
  const usage = kind === "usage";
  const folder = usage ? "events" : "snapshots";
  const marker = usage ? "pending-store-transaction.json" : "pending-quota-transaction.json";
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "qb-transaction-"));
    await mkdir(path.join(root, folder));
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  const recover = () => usage ? new PortableUsageStore(root).recoverPending() : readQuotaSnapshots(root);

  async function prepare(corrupt: boolean, alreadyRenamed: boolean) {
    const entries = [];
    for (const month of ["01", "02"]) {
      const target = path.join(folder, "2026-" + month + ".jsonl");
      const temporary = target + ".1.1." + randomUUID() + ".tmp";
      const sha256 = createHash("sha256").update(month).digest("hex");
      entries.push({ target, temporary, sha256 });
      await writeFile(path.join(root, alreadyRenamed && month === "01" ? target : temporary),
        corrupt && month === "02" ? "broken" : month);
    }
    await writeFile(path.join(root, marker), JSON.stringify({
      schemaVersion: 1, transactionId: randomUUID(), entries, ...(usage ? { remove: [] } : {}),
    }));
    return entries;
  }

  it("checks all checksums before replacing the first target", async () => {
    const entries = await prepare(true, false);
    await expect(recover()).rejects.toThrow("checksum mismatch");
    await expect(stat(path.join(root, entries[0].target))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(root, entries[0].temporary), "utf8")).toBe("01");
    expect((await stat(path.join(root, marker))).isFile()).toBe(true);
  });

  it("requires a matching committed target if a temporary has disappeared", async () => {
    const entries = await prepare(false, true);
    await writeFile(path.join(root, entries[0].target), "unexpected");
    await expect(recover()).rejects.toThrow("cannot be recovered safely");
    expect(await readFile(path.join(root, entries[1].temporary), "utf8")).toBe("02");
    await expect(stat(path.join(root, entries[1].target))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a marker from the other store before applying any target", async () => {
    const entries = await prepare(false, false);
    await writeFile(path.join(root, marker), JSON.stringify({
      schemaVersion: 1, transactionId: randomUUID(), entries, ...(usage ? {} : { remove: [] }),
    }));
    await expect(recover()).rejects.toThrow("Invalid pending portable");
    expect(await readFile(path.join(root, entries[0].temporary), "utf8")).toBe("01");
  });

  it("resumes a version 1 marker after a partial rename and stays idempotent", async () => {
    const entries = await prepare(false, true);
    await recover();
    await recover();
    for (const [index, entry] of entries.entries()) {
      expect(await readFile(path.join(root, entry.target), "utf8")).toBe("0" + (index + 1));
    }
    await expect(stat(path.join(root, marker))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

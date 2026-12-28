import * as fs from "node:fs/promises";
import path from "node:path";

// Never call store.read(): opening the store can recover transactions and clean temporary files.
export async function readOnlyPartitions(root: string) {
  const dir = path.join(root, "events");
  if (!(await fs.lstat(root)).isDirectory() || !(await fs.lstat(dir)).isDirectory()) throw new Error("Invalid store");
  if ((await fs.readdir(root)).includes("pending-store-transaction.json")) throw new Error("Pending transaction");
  const files = [];
  for (const name of (await fs.readdir(dir)).sort()) {
    if (!/^\d{4}-(0[1-9]|1[0-2])\.jsonl$/.test(name)) continue;
    const file = path.join(dir, name);
    const stat = await fs.lstat(file, { bigint: true });
    if (!stat.isFile()) throw new Error("Expected a regular partition");
    files.push({ file, month: name.slice(0, 7), version: [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("-") });
  }
  return files;
}

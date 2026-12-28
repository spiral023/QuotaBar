import fs from "node:fs/promises";
import path from "node:path";

export interface TranscriptFile { file: string; baseDir: string }

/** Enumerate regular transcripts in a known root. Do not descend into
 * junctions or materialize compressed contents next to their sources. */
export async function transcriptFiles(
  baseDir: string, codex: boolean, ignoredLink?: () => void,
): Promise<TranscriptFile[]> {
  const refs: TranscriptFile[] = [];
  if (!(await fs.lstat(baseDir)).isDirectory()) throw new Error("Invalid transcript directory");
  const pending = [baseDir];
  while (pending.length) {
    const dir = pending.pop()!;
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) { ignoredLink?.(); continue; }
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) pending.push(file);
      else if (entry.isFile() && (entry.name.endsWith(".jsonl") || (codex && entry.name.endsWith(".jsonl.zst")))) {
        refs.push({ baseDir, file });
      }
    }
  }
  return refs;
}

import { createInterface } from "node:readline";

export type TranscriptIssue = "invalidJson" | "unfinishedLine" | "invalidUsage" | "unsupportedUsage" | "unpairedRecord";

/** Classify incomplete tails without mistaking a newline-terminated, malformed
 * record for an in-progress append. Never report line contents or file paths. */
export async function* transcriptRecords(
  input: NodeJS.ReadableStream,
  onIssue?: (kind: TranscriptIssue) => void,
): AsyncGenerator<Record<string, unknown>> {
  let terminated = true;
  let invalid = false;
  const lines = createInterface({ input, crlfDelay: Infinity });
  const observe = (chunk: string | Buffer) => {
    if (!chunk.length) return;
    const tail = chunk[chunk.length - 1];
    terminated = tail === "\n" || tail === "\r" || tail === 10 || tail === 13;
  };
  if (onIssue) input.on("data", observe);
  try {
    for await (const line of lines) {
      if (invalid) {
        onIssue?.("invalidJson");
        invalid = false;
      }
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry: unknown;
      try { entry = JSON.parse(trimmed); }
      catch { invalid = true; continue; }
      if (entry && typeof entry === "object" && !Array.isArray(entry)) yield entry as Record<string, unknown>;
    }
    if (invalid) onIssue?.(terminated ? "invalidJson" : "unfinishedLine");
  } finally {
    if (onIssue) input.removeListener("data", observe);
    lines.close();
  }
}

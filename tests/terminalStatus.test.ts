import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

const shells = ["powershell.exe", "pwsh.exe"].filter(shell => {
  if (process.platform !== "win32") return shell === "powershell.exe";
  if (shell === "powershell.exe") return true;
  try { execFileSync("where.exe", [shell], { stdio: "ignore" }); return true; }
  catch { return false; }
});

for (const shell of shells) {
  it.skipIf(process.platform !== "win32")(`reads only cached quota fields and handles old or missing data in ${shell}`, () => {
    const home = mkdtempSync(join(tmpdir(), "quotabar-terminal-"));
    const cache = join(home, ".quotabar-win", "cache");
    const run = (...args: string[]) => execFileSync(shell, [
      "-NoProfile", "-NonInteractive", "-File", resolve("tools/quotabar-status.ps1"), ...args,
    ], { env: { ...process.env, USERPROFILE: home }, encoding: "utf8", timeout: 10000 }).trim();
    try {
      expect(run()).toBe("QuotaBar: no cached readings");
      mkdirSync(cache, { recursive: true });
      const windows = [{ name: "fiveHour", usedPercent: 12 }, { name: "weekly", usedPercent: 0 }];
      const original = { provider: "claude", status: "ok", updatedAt: new Date().toISOString(),
        identity: { email: "private@example.invalid" }, windows };
      writeFileSync(join(cache, "usage-snapshots.json"), JSON.stringify([
        original, { ...original, provider: "codex", updatedAt: "2001-01-01T00:00:00Z" },
        { ...original, provider: "other" },
      ]));
      expect(run()).toBe("Claude 5h 12% week 0% | Codex 5h 12% week 0% [stale]");
      expect(JSON.parse(run("-Provider", "codex", "-Json"))).toEqual([
        { provider: "Codex", status: "stale", usedPercent: { "5h": 12, week: 0 } },
      ]);
      const reset = "2026-03-29T11:00:00.000Z";
      writeFileSync(join(cache, "usage-snapshots.json"), JSON.stringify([
        { ...original, status: "stale", measuredAt: "2001-01-01T00:00:00Z",
          windows: [{ name: "fiveHour", usedPercent: 12.35, resetsAt: reset, label: "private" },
            { name: "weekly", usedPercent: 0 }, { name: "session", usedPercent: true }, { name: "unknown", usedPercent: 10 }] },
        { ...original, provider: "codex", status: "error", errorMessage: "private" },
        { ...original, provider: "codex", updatedAt: "invalid" },
      ]));
      const snapshot = run("-Snapshot");
      expect(snapshot).not.toMatch(/private|identity|example|email|errorMessage/);
      expect(JSON.parse(snapshot)).toMatchObject({ schemaVersion: 1, providers: [
        { account: "Claude 1", status: "stale", measuredAt: "2001-01-01T00:00:00.000Z", ageSeconds: expect.any(Number),
          windows: [{ name: "fiveHour", usedPercent: 12.4, remainingPercent: 87.6, resetsAt: reset },
            { name: "weekly", usedPercent: 0, remainingPercent: 100, resetsAt: null }] },
        { account: "Codex 1", status: "unavailable", ageSeconds: null, windows: [] },
        { account: "Codex 2", status: "stale", ageSeconds: null },
      ] });
      const detailed = run("-Provider", "claude", "-Detailed");
      expect(detailed).toMatch(/Claude 1 \[stale, age \d+s\]/);
      expect(detailed).toContain("reset " + reset);
      expect(detailed).not.toMatch(/private|Codex/);
      writeFileSync(join(cache, "usage-snapshots.json"), "{");
      expect(JSON.parse(run("-Snapshot"))).toMatchObject({ schemaVersion: 1, providers: [] });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 65000);
}

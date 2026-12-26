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
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 35000);
}

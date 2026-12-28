// Run after npm run build. Each process gets a synthetic home and a separate Electron profile.
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "quotabar-report-smoke-"));
const root = path.join(home, ".quotabar-win");
const file = path.join(root, "usage", "events", "2026-03.jsonl");
const snapshot = path.join(root, "cache", "usage-snapshots.json");
const temp = path.join(home, "temp");
fs.mkdirSync(temp);
const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, "appdata"),
  TEMP: temp, TMP: temp, TMPDIR: temp,
  LOCALAPPDATA: path.join(home, "local"), CODEX_HOME: path.join(home, ".codex"), CLAUDE_CONFIG_DIR: path.join(home, ".claude") };
delete env.ELECTRON_RUN_AS_NODE;
fs.mkdirSync(env.APPDATA);
fs.mkdirSync(env.LOCALAPPDATA);
const run = (binary, prefix, flags, code = 0) => {
  const result = spawnSync(binary, [...prefix, ...flags], { env, windowsHide: true, encoding: "utf8", timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
  if (result.status !== code) {
    for (const line of result.stderr.split(/\r?\n/)) {
      if (/FATAL|Check failed|ERROR:/.test(line) && !/private|[A-Za-z0-9_-]{50}|@/i.test(line)) console.error(line.slice(0, 240));
    }
  }
  assert.equal(result.status, code, "Unexpected report process exit " + (result.error?.code || result.status));
  assert.doesNotMatch(result.stdout + result.stderr, /hidden-person|invalid@local|private-name/);
  if (!code && flags.includes("csv")) return result.stdout.trim();
  return code ? result.stderr : JSON.parse(result.stdout);
};
try {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(snapshot), { recursive: true });
  const data = Array.from({ length: 360 }, (_, i) => ({
    schemaVersion: 1, provider: "claude", source: "claude-log", synthetic: false, projectName: "private-name",
    projectId: (i % 2 ? "a" : "b").repeat(64), sessionKey: "hidden-person-" + i, id: "event" + i,
    occurredAt: "2026-03-28T23:15:00.000Z", model: "sonnet",
    inputTokens: 10, outputTokens: 5, cacheCreationTokens: 0, cacheReadTokens: 0, reasoningOutputTokens: 0,
    costUSD: 0.1,
  }));
  fs.writeFileSync(file, data.map(event => JSON.stringify(event)).join("\n"));
  fs.writeFileSync(snapshot, JSON.stringify([{ provider: "claude", status: "ok", updatedAt: new Date().toISOString(),
    identity: { email: "invalid@local" }, windows: [{ name: "fiveHour", usedPercent: 37 }] }]));
  const state = () => fs.readdirSync(root, { recursive: true }).map(name => {
    const target = path.join(root, name);
    const stat = fs.lstatSync(target, { bigint: true });
    return [name, stat.mtimeNs, stat.size, stat.isFile() && fs.readFileSync(target, "utf8")];
  });
  const before = state();
  const commands = [["Node", process.execPath, ["dist/reports/command.js"]]];
  if (process.argv.includes("--electron")) commands.push(["Electron", require("electron"), ["."]]);
  if (process.argv.includes("--packaged")) {
    const dir = path.join(__dirname, "..", "package-output", "preflight-reports", "win-unpacked");
    const script = path.join(dir, "resources", "quotabar-status.ps1");
    assert.ok(fs.readFileSync(script).equals(fs.readFileSync(path.join(__dirname, "quotabar-status.ps1"))));
    commands.push(["Packaged Windows", path.join(dir, "QuotaBar.exe"), []]);
    if (process.platform === "win32") {
      // The Windows host may emit a leading blank line. Verify that the documented
      // pipeline sends exactly one JSON document to each available PowerShell edition.
      for (const shell of ["powershell.exe", "pwsh.exe"]) {
        const test = String.raw`
          $ErrorActionPreference = 'Stop'
          $report = & '.\QuotaBar.exe' --report --group projects --no-cost | Out-String | ConvertFrom-Json
          $status = & '.\QuotaBar.exe' --status --provider claude | Out-String | ConvertFrom-Json
          if (@($report).Count -ne 1 -or $report.rows.Count -ne 2 -or $report.totals.totalTokens -ne 5400) { exit 1 }
          if (@($status).Count -ne 1 -or $status.providers[0].windows[0].remainingPercent -ne 63) { exit 1 }
          Write-Output 'ok'`;
        const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command", test],
          { cwd: dir, env, windowsHide: true, encoding: "utf8", timeout: 30000 });
        if (shell === "pwsh.exe" && result.error?.code === "ENOENT") continue;
        assert.equal(result.status, 0, shell + " report pipeline");
        assert.equal(result.stdout.trim(), "ok");
        console.log(shell + " packaged JSON pipeline verified");
      }
    }
  }
  const report = ["--report", "--since", "2026-03-29", "--until", "2026-03-29", "--timezone", "Europe/Vienna", "--no-cost"];
  for (const [label, binary, prefix] of commands) {
    const projects = run(binary, prefix, [...report, "--group", "projects"]);
    assert.equal(projects.rows.length, 2);
    assert.equal(projects.totals.totalTokens, 5400);
    assert.doesNotMatch(JSON.stringify(projects), /cost|USD|price|pricing|[a-f0-9]{64}/i);
    const sessions = run(binary, prefix, [...report, "--group", "sessions", "--format", "csv"]);
    assert.equal(sessions.split("\n").length, 361);
    assert.equal(run(binary, prefix, ["--status"]).providers[0].windows[0].usedPercent, 37);
    assert.match(run(binary, prefix, ["--report", "--since", "invalid"], 2), /Invalid report options/);
    assert.ok(require("node:util").isDeepStrictEqual(state(), before), "Read-only command changed its data folder");
    console.log(label + " reports, long CSV, status, exit codes and unchanged profile verified");
  }
  // Creating the fixture journal changes the parent directory timestamp. Take a new baseline here.
  const journal = path.join(root, "usage", "pending-store-transaction.json");
  fs.writeFileSync(journal, "synthetic pending transaction");
  const pending = state();
  for (const [label, binary, prefix] of commands) {
    assert.match(run(binary, prefix, report, 1), /Usage history is unavailable/);
    assert.ok(require("node:util").isDeepStrictEqual(state(), pending), "Command attempted recovery");
    console.log(label + " refused a pending transaction, unchanged journal and directory verified");
  }
  assert.deepEqual(fs.readdirSync(temp).filter(name => name.startsWith("quotabar-command-")), []);
  console.log("Temporary command profile cleanup verified");
} finally {
  if (path.dirname(home) !== path.resolve(os.tmpdir()) || !path.basename(home).startsWith("quotabar-report-smoke-")) {
    throw new Error("Unverified smoke directory");
  }
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}

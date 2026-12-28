import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { app } from "electron";

/** Run the bundled entry point before Chromium starts. Waiting for app readiness
 * would create persistent GPU caches and lock the temporary profile on Windows.
 * Only this separate one-shot process waits. The running tray is independent. */
export function runDesktopCommand(args: readonly string[]) {
  let profile: string | undefined;
  let code = 1;
  try {
    // Fail closed if a distribution ever disables Electron's RunAsNode fuse.
    if (process.env.QUOTABAR_COMMAND_CHILD === "1") throw new Error("Command runtime unavailable");
    profile = mkdtempSync(path.join(app.getPath("temp"), "quotabar-command-"));
    app.setPath("userData", profile);
    app.setPath("sessionData", profile);
    app.disableHardwareAcceleration();
    const entry = path.join(__dirname, "..", "reports", "command.js");
    const result = spawnSync(process.execPath, [entry, ...args], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", QUOTABAR_COMMAND_CHILD: "1" },
      windowsHide: true,
      stdio: ["ignore", "inherit", "inherit"],
    });
    if (result.error || result.status === null || ![0, 1, 2].includes(result.status)) {
      throw new Error("Report process failed");
    }
    code = result.status;
  } catch {
    process.stderr.write("Could not start the local report.\n");
  } finally {
    if (profile) {
      try { rmSync(profile, { recursive: true, force: true, maxRetries: 2 }); }
      catch { /* Do not replace the command's exit code on a temporary filesystem error. */ }
    }
    app.exit(code);
  }
}

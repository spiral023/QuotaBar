# Testing QuotaBar

How to run unit tests and verify QuotaBar in a real Electron window.

## Unit tests

```bash
npm run typecheck # strict source and test typecheck
npm test          # vitest run
npm run build     # tsc — always run both before completion
```

## Usage accounting and history review

Run `npm test -- tests/usageComparisonCases.test.ts tests/usageCoverage.test.ts tests/usageReviewEvidence.test.ts tests/requestPricing.test.ts tests/usageWindow.test.ts` for the cross-provider scenarios, thresholds, read-only comparison, archive handling and stored rolling costs. All fixtures are synthetic. Run `node tools/check-usage-mutations.mjs` to verify that the tests detect intentional accounting errors. See [usage verification](docs/usage-verification.md).

Run `npm run test:electron` with the repository's Node version. The isolated desktop test checks the review summary, monthly details, cancellation, stored live costs and the empty first-run state. It creates a temporary compressed rollout outside the onboarding profile.

## Read-only reports and local status

Run `npm test -- tests/projectIdentity.test.ts tests/priceDetails.test.ts tests/turnDetails.test.ts tests/historyInsights.test.ts tests/readOnlyCommand.test.ts tests/terminalStatus.test.ts tests/usageCoverage.test.ts`. The fixtures include equal folder names, legacy rows, recorded zero, partial prices, conflicting turn ownership, overlapping tools, missing measurements, cancellation and upgrade boundaries.

After `npm run build`, run `node tools/report-cli-smoke.cjs --electron`. Both Node and Electron use a temporary home. The check parses the complete redirected output, checks nonzero exit codes for invalid flags and a pending transaction and compares the test data folder before and after each command. On Windows the terminal tests also check the installed PowerShell editions. The [local status schema](docs/quotabar-status.schema.json) and example use only synthetic values.

To include the packaged entry point, use a fresh output directory with `node node_modules/electron-builder/cli.js --win --dir --publish never --config.directories.output=package-output/preflight-reports --config.electronDist=node_modules/electron/dist`. Run `node tools/report-cli-smoke.cjs --electron --packaged`. This also checks the bundled PowerShell helper byte for byte, parses the documented pipelines with the available Windows PowerShell editions and verifies that no temporary command profiles remain.

Run `npm run test:electron` to exercise **History → Projects** and **Insights** in real Electron windows. Check local name editing and reset, privacy, time zones, price sources and differences, turn progress and cancellation, and both export formats without costs. The suite compares an America/New_York daily JSON export with costs and a UTC project export without costs to separate CLI processes reading the same fixture. It excludes the generation time and rounds USD fields to 12 decimal places. The fixture supplies the only permitted rollout folder. Inspect the `history-*.png` screenshots under `package-output/smoke/`. Never point these checks at a personal profile.

## Local profile performance

After building, run `node tools/benchmark-profile.cjs --local` only with the
profile owner's consent. It reads the standard monthly QuotaBar usage and
quota files and scans file metadata under standard Windows and discovered WSL
roots. It does not import raw conversations or use provider credentials.
Session and event identifiers are salted, project names are replaced and
optional quota labels, plans and costs are omitted. The temporary profile
still contains event times, models, usage and costs. The launcher removes it
when the run ends. Only timing, memory and counts are printed.

The Electron driver opens a real dashboard, invokes its IPC handlers and
checks report totals and main-thread responsiveness. A quota write targets
only the temporary profile. Use `--packaged` to exercise the unpacked ASAR
under `package-output/profile-performance`. The optional `--baseline` switch
uses the older `tray-performance` ASAR and reports its timer gaps without
enforcing the 500 ms ceiling. The synthetic tray benchmark accepts
`--profile-packaged` to check the same new build.

## Automated Electron smoke test

Use the Node version in `.nvmrc` and the npm version declared in `package.json`.

```bash
npm ci
npm run verify
npm run test:electron
npm run package
```

`test:electron` launches the actual Electron runtime with real IPC handlers and
synthetic usage in a disposable home. It checks seven tabs at 900×660 and
750×520, the compact window, portable Ready/Preparing/Needs attention states,
import/export cancellation, renderer sandbox settings, blocked navigation and
window creation, invalid inputs, and rejection of an unregistered window.
The design regression suite also exercises the live agent monitor, cross-project
cost filtering, session spike and cache thresholds, daily quota preferences,
saved reset expiries, provider recommendations, provider reordering, budget details,
report filters, chart controls, model thresholds, unsaved alert drafts, direct
mute, subscription changes, archive selection and cleanup review. It checks the
compact report views, onboarding and the tray popup. Tray commands are captured
by the fixture so login, restart and Windows startup actions never run.
The History test routes save dialogs to the disposable directory and reads
back project JSON and filtered session CSV. It also checks cancellation.
It verifies the default privacy choice, a one-off named export and unchanged
dashboard privacy. Additional accounts use injected readings for secondary
logins, OpenRouter and DeepSeek. A manual refresh fails for one test login
and the previous timestamped metrics remain visible alongside healthy readings. The Windows unit suite runs the status script with a temporary
user profile under Windows PowerShell and, when available, PowerShell 7.
Screenshots are written to ignored `package-output/smoke/` for visual review.
The fixture is removed in `finally`. It never starts provider polling or reads
production credentials. Installer and auto-update installation still need a
separate acceptance test; building an installer alone does not prove installation.

Maintenance validation on 2026-11-14 used Node 22.23.4, npm 11.21.1 and Electron
45.3.2. The full suite passed 1,491 tests (seven subprocess fixtures skipped in
the ordinary parent run), plus strict typecheck, lint, build and the live smoke
test including onboarding. Setup, portable and ZIP builds succeeded. Fifty
runtime files in `app.asar` matched the working build, including the bundled
preload, renderer modules, CSS, Chart.js and local font assets/licenses.

The setup installer was also installed, launched and silently uninstalled in a
network-isolated Windows Sandbox. Product version was 2.3.1.0 and user settings
survived the default uninstall. The host installation was not used for this
acceptance test. A real auto-update installation was not exercised.

## Tray latency under load

Run on Windows without other build, benchmark or test jobs.

```powershell
npm run build
node tools/benchmark-tray.cjs
node tools/benchmark-tray.cjs 600000
```

The quick check uses the real Electron tray listeners and one hidden popup.
The large run writes synthetic monthly partitions in a disposable home and
adds one local source row in each of two passes. It uses offline pricing.
It checks the stored rows and prices, revision changes, ownership on the
second pass, native visibility, popup contents, blur and renderer reuse.
It fails if a click or main-thread heartbeat stalls for a second under load.
For a local Windows package built with output directory
`package-output/tray-performance`, append `--packaged` to load the code,
preload and renderer from its `win-unpacked/resources/app.asar`.

Times are milliseconds from the scheduled synthetic click to the native
window's show event. The timer can be late when the main thread is blocked.
This includes that delay and excludes Windows input delivery and physical
display latency. See [PERFORMANCE.md](PERFORMANCE.md) for measurements.

## Live workload checks

Run the focused checks with the project's pinned Node version.

```bash
npm test -- tests/liveLimits.test.ts tests/serviceStatus.test.ts tests/scopedWarnings.test.ts tests/liveRenderer.test.ts tests/trayMenu.test.ts tests/trayPresentation.test.ts
npm test -- tests/liveAccounts.test.ts tests/linkedAccounts.test.ts tests/remainingSeries.test.ts tests/windowBudgetWeeklyOnly.test.ts tests/refreshLoop.test.ts tests/snapshotCache.test.ts
npm run test:electron
```

The Electron fixture seeds quota samples only after verifying its disposable profile and quota directory. It uses simulated provider responses. It checks all of the following in the real renderer and tray popup.

- Keep general Codex windows at 30% and 33% alongside Spark at 99% and a 42.50 credit balance. Check a scoped-only response, zero credits and Claude extra usage without a cap.
- Show an incident with a current reading, a timeout with a healthy service and a rate limit with a retry time. Keep public requests off by default.
- Rename and pin a primary login, switch logins, then pin an additional account. Reload, enable privacy and remove the pin. Verify both primary meters, the account editor and the shared history label.
- Inspect the chart datasets for the exact final sample time, separate projection, even-use guide, interrupted measurements and a bonus reset. Switch between remaining and used values and verify that stale readings have no projection.

Use `package-output/smoke/live-*.png` for visual inspection. Keep real profiles out of these checks. Fake timers cover all four polling intervals and compare request counts and maximum extra detection time against fixed polling.

After building, run these checks in separate processes to measure CPU time and
peak RSS for 200 simulated hours with two in-memory providers. Each hour
starts a new loop with the default two-minute cadence. The checks include
the initial read and the tick at one hour. The idle case starts already idle.

```powershell
node --expose-gc tools/benchmark-polling.cjs fixed
node --expose-gc tools/benchmark-polling.cjs idle
```

Alternate the order and compare medians. These short Node measurements
exclude the network, Electron rendering, background ingestion and disk I/O
for usage data. They cannot establish battery savings on a laptop.

Account regression tests cover out-of-order manual and automatic replies,
short provider cooldowns, expired sessions and shutdown during an active request.
The Electron smoke suite checks Customize, cancellation, disclosure state after a reload,
hidden account and agent requests, primary limits, warning visibility and compact layout.
The following measurements use disposable homes. Keep timed comparisons on the same
machine with a similar workload and run the two retention tests separately for profiling.

```bash
npm run build
node tools/benchmark-live.cjs local
node tools/electron-soak.cjs 30 --live
node --expose-gc tools/soak-runtime.cjs 120 100000 --live
```

The benchmark uses ten simulated accounts, 200 recent sessions and 100,000 events.
It checks the native window state, the folded monitor's DOM, cached reads during 21
refreshes, concurrent account requests, daily history totals and a saved project export.
The main-process heartbeat measures the largest gap between 10 ms timer callbacks
during export. OS caching and worker I/O are outside the main store's file-read counter.
Electron retention rotates through all tabs and window sizes, opens and closes the
monitor and ingests new events. The Node test exercises the store, activity monitor,
logging, file cache and analytics caches in real time. See the ignored reports in
`package-output/performance-ingestion/` and the measurements in [PERFORMANCE.md](PERFORMANCE.md).

### Local Windows checks on 2026-12-26

`npm run verify` passed with 1,850 tests and seven skips. Both npm audits
reported zero findings. Electron 45.5.0 passed the seven-tab suite at both
window sizes and the compact checks. Building with `--win --publish never`
produced unsigned setup, portable and ZIP packages in an isolated output
directory before the final account review. All 213 checked runtime files matched that build byte for
byte in the packaged app. The ZIP contained the same app archive.

The Windows Sandbox upgrade from the original 3.0.3 installer to a test-only
3.0.4 build rejected a bad checksum, installed from the local feed, relaunched
a single instance, cleared its lock and retained the test data and startup
registration. The test did not exercise a public feed or code signing.

## Live renderer verification in Electron

Renderer changes under `src/renderer/` must be checked in a real Electron window with real IPC handlers. Use an isolated entry point so the running QuotaBar tray instance and production data remain untouched.

### Why not use `npm run dev`?

- `main.ts` holds a single-instance lock. If QuotaBar is already running in the tray, a second instance exits immediately.
- The app window normally opens through the tray, which is awkward to automate.

### Isolated recipe

All view IPC handlers are registered by `DetailsWindowController`. A minimal temporary entry point is sufficient—no tray, lock, or refresh loops. The driver creates a disposable home first; the Electron entry point applies that home before importing any QuotaBar module.

1. Create `verify-main.cjs` temporarily in the repository root:

```js
const path = require('path');
const { app } = require('electron');

const fixtureRoot = process.env.QB_FIXTURE_ROOT;
if (!fixtureRoot) throw new Error('QB_FIXTURE_ROOT is required');
process.env.USERPROFILE = fixtureRoot;
process.env.HOME = fixtureRoot;
app.setPath('userData', path.join(fixtureRoot, 'electron-user-data'));

// Import only after the fixture environment and Electron userData are isolated.
const { DetailsWindowController } = require('./dist/main/detailsWindow.js');

app.whenReady().then(() => {
  global.verifyController = new DetailsWindowController(() => null, undefined);
  global.verifyController.open(() => {});
});
```

2. Create `verify-drive.cjs` to control it through the existing `playwright-core` dependency:

```js
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');

// Editor and agent environments may set this. Electron must not run as plain Node.
delete process.env.ELECTRON_RUN_AS_NODE;

(async () => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'quotabar-renderer-'));
  let electronApp;
  try {
    electronApp = await _electron.launch({
      args: ['verify-main.cjs'],
      cwd: __dirname,
      env: {
        ...process.env,
        QB_FIXTURE_ROOT: fixtureRoot,
        USERPROFILE: fixtureRoot,
        HOME: fixtureRoot,
      },
    });
    const page = await electronApp.firstWindow();
    await page.waitForLoadState('domcontentloaded');

    await page.evaluate(() => {
      document.body.classList.add('view-dashboard');
      document.body.classList.remove('view-compact');
    });

    await page.click('#tab-system');
    await page.screenshot({ path: path.join(fixtureRoot, 'verify.png') });

    await electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setSize(750, 660);
    });
  } finally {
    if (electronApp) await electronApp.close();
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  }
})().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
```

Run it with `node verify-drive.cjs`.

### Useful measurement patterns

- To detect wrapping, count unique `top` positions of flex children:

  ```js
  const tops = [...new Set([...bar.children].map((element) => Math.round(element.getBoundingClientRect().top)))];
  // More than two positions, allowing for height variance, indicates wrapping.
  ```

- For a width budget, add child widths and gaps and compare them with the available content width.
- Inspect screenshots visually, but also measure layout in the page; screenshots alone do not prove dimensions or overflow.

### Portable cross-user fixture test

Never run archive tests against `%USERPROFILE%\.quotabar-win`. Create disposable homes under `%TEMP%`, pass those exact directories to the portable store and archive APIs, and remove the fixture tree afterward.

```powershell
$fixtureRoot = Join-Path $env:TEMP ("quotabar-portable-" + [guid]::NewGuid())
$aliceHome = Join-Path $fixtureRoot "Alice"
$bobHome = Join-Path $fixtureRoot "Bob"
New-Item -ItemType Directory -Force $aliceHome, $bobHome | Out-Null
```

The automated or temporary harness must then:

1. Set Alice's app directory to `$aliceHome\.quotabar-win` and populate it only through portable store APIs with synthetic usage, quota, and machine-independent settings. Use a synthetic configured root such as `C:\Users\Alice\.claude`; do not copy provider credentials or logs.
2. Export Alice's portable archive and verify its manifest. Assert that it contains no `auth.json`, `.credentials.json`, provider JSONL source logs, app logs, caches, backup directories, or ingestion state.
3. Set Bob's app directory to `$bobHome\.quotabar-win`, stage Alice's portable export, and apply the pending import. Separately verify that the automatic backup exists outside Bob's app directory under `$bobHome\QuotaBar Backups\`, matches the recorded size and checksum, and can be reopened with every entry readable. Never pass the automatic backup to System Import: it is a private full same-machine recovery artifact, not a portable archive.
4. Assert replacement semantics: Bob's previous portable statistics/settings are absent and Alice's synthetic portable values are present. Do not expect a merge.
5. Load Bob's settings and System data. Assert that no active Claude or Codex root starts with `C:\Users\Alice`, that target roots resolve under Bob's fixture home, and that the only reported migration value is one of `pending`, `running`, `complete`, or `failed`.
6. Launch the isolated Electron harness with Bob's fixture environment, open **System**, and verify the QuotaBar panel shows the expected `Portable data` state plus the Export and Import controls. Select only Alice's portable export ZIP in System Import. Confirm replacement and backup copy, then cancel before any second import; never select an automatic backup ZIP there.
7. Close Electron and remove `$fixtureRoot` in a `finally` block. Also remove temporary `verify-*.cjs` files and screenshots.

When launching fixture Electron processes, override both `USERPROFILE` and `HOME` before importing QuotaBar modules, and give Electron a fixture-only `userData` directory. Print fixture paths and counts only—never file contents, tokens, cookies, authorization headers, or JWTs.

### Verification conditions

- Run `npm run build` first when `src/main/` changed. Renderer files are loaded directly.
- Check Dashboard at 900×660 and 750×520, and Compact at its current minimum size, 411×672.
- In the System panel, visually verify `Portable data: Ready`, `Portable data: Preparing`, and `Portable data: Needs attention` with synthetic states. Confirm the status does not expose migration-file contents.
- Temporary harnesses, fixture data, ZIP files, and screenshots are disposable artifacts and must not be committed.


### Persisted daily metrics

`PortableUsageStore.readDaily(timeZone, range)` caches additive provider/model
metrics by local calendar day. Daily, weekly and monthly portable reports and
Models consume these rows. Hourly, project, instance and session reports, plus
detailed activity/session analytics, retain canonical event reads.

The cache is disposable (`usage/daily-rollups/` and
`usage/daily-rollups-revision`), excluded from portable exports, and scoped by
schema version, timezone, partition identities and a durable write generation.
The generation changes under the portable root lock before source writes,
including append and interrupted-transaction recovery. Metadata-only ingestion
checkpoints preserve the cache. A corrupt/stale/unwritable cache falls back to
canonical data. Partial instant ranges read the affected boundary groups from
canonical events; stored cost components are reconciled per event before summing.
Missing pricing evidence remains unavailable in Models.

Run `node tools/benchmark-rollups.cjs` after building, with the declared Node
runtime. It compares raw, first-cache and fresh-process cached daily reports on
100,000 synthetic events, checks numerical equivalence at six decimal places,
and asserts zero JSONL reads on cache hits. It cleans its own disposable home.
Tracked source changes rebuild only affected UTC-month contributions, then
merge local-day rows. Untracked external changes rebuild the full snapshot with
global ID deduplication. Run `node tools/benchmark-incremental-rollups.cjs` to
measure a daily read after one changed month with canonical-result verification.

### Real installed auto-update test

#### Upgrade from the published 3.1.1 installer

Run `npm run build` followed by `node tools/test-update.cjs --from-3.1.1`
with Windows Sandbox and GitHub CLI available. The runner verifies the original
3.1.1 setup against its GitHub SHA-256 digest and packages the current source
as 3.2.0 for the guest-only feed. It checks installation, restart, startup
registration and retention of synthetic settings and usage. Results are in
`package-output/update-3.1.1/`.

#### Upgrade from the published 3.1.0 installer

Run `npm run build` followed by `node tools/test-update.cjs --from-3.1.0`
with Windows Sandbox and GitHub CLI available. This pins the original 3.1.0
installer digest and uses the current sources packaged as 3.1.1 with a guest-only
loopback feed. The same installation, restart and data retention checks as
below apply. Results are in `package-output/update-3.1.0/`.

#### Upgrade from the published 3.0.3 installer

With Windows Sandbox enabled and GitHub CLI available, run the following
from the repository root using the declared Node and npm versions.

```powershell
npm run build
node tools/test-update.cjs --from-3.0.3
```

The runner fetches the published setup into `package-output/update-3.0.3/old/`
if missing and checks its pinned GitHub asset digest every time. The guest
installs it unchanged and replaces only the installed `resources/app-update.yml`
with the loopback feed configuration before starting the baseline. The target
uses the current sources with guest-only version 3.0.4. Publishing is disabled.
`--reuse-builds` skips rebuilding the local target and still checks runtime files.

The guest registers Windows startup through the baseline CLI. The test
checks that the same registration survives, exactly one main process starts
and remains running, and the application lock clears. The published baseline
may leave a lock behind. The result records this separately as
`baselineLockPresent` so recovery cannot be mistaken for a clean shutdown.
The test also validates the installed update, settings and usage as below.
The result directory is under `package-output/update-3.0.3/`.

The 2026-12-26 run from the verified 3.0.3 release passed. It rejected a bad
checksum, downloaded the valid local target and observed one automatic main
process. The baseline left no application lock. The startup entry, settings
and canonical usage data survived. The updated app reported no newer version.

#### Same-source shutdown regression

Run `npm run test:update` on Windows with Windows Sandbox enabled. The test
builds NSIS versions 2.3.1 and 2.3.2 from the current source with a guest-local
generic update feed. The repository version, public releases and host
installation remain unchanged. Publishing is disabled.

The guest installs into a custom directory, seeds synthetic settings/usage,
starts the production packaged app, and controls its real renderer over CDP.
It verifies rejection of a deliberately wrong SHA-512, retries a valid download,
clicks **Install update**, and observes the new executable version and automatic
relaunch. Only after that observation does it reopen with CDP to verify the new
version, retained settings and identical canonical usage bytes, plus an idle
update check with no newer version. Development updater stubs are not used.

The test checks for a leftover `.portable-store.lock` after the original
process exits and before the new main process appears. A leftover lock or
an unobserved handoff fails the test, even if the updated app could recover.
A passing run records `shutdownLockChecked: true` in `result.json`.
The ordinary Vitest suite also exercises the production shutdown drain and
verifies that late updater messages cannot reacquire the application lock.

Builds and result JSON/screenshots are under `package-output/update-smoke/`.
The read-only guest mapping contains only those fixture builds; the writable
mapping contains only that run's results. Guest networking, clipboard, camera
and microphone are disabled. The HTTP server listens on guest loopback.
The guest shuts down afterward. A failed run reports its artifact directory.
The test does not cover public GitHub/CDN delivery, certificate signing or
SmartScreen reputation. It must not be added as an unattended CI release step.

The installed test also exercises custom-directory NSIS detection and the
first packaged CLI argument (`--open-window`). These regressions have focused
unit coverage in `appIdentity.test.ts` and `cli.test.ts`.

Automatic relaunch must now be a newly created main process, excluding Chromium
children, with the updated version's startup recorded before the separate CDP
verification launch. Older runs observed any surviving QuotaBar PID; that alone
did not prove a successful automatic main-process restart. A failure reports its
phase and leaves `dataRetained` null until the data comparison actually runs.
Credential-free guest process traces and startup diagnostics distinguish a failed
automatic launch from changed usage data. Diagnostic manual starts never count
as a passing automatic relaunch.

The live updater pushes `update:state` to the existing System panel. Only the
version/update panel is replaced, preserving drafts and transfer dialogs. The
Electron smoke test checks progress, the install button and an edited root field;
the installed test requires the button to appear without navigation or reload.
The usage checksum baseline is captured after the original app finishes startup
migration/cost enrichment, with the seeded token and cost values checked before
installing. This separates normal initial serialization from update retention.
Imported ISO timestamps with offsets remain individual derived rows so lexical
ordering cannot distort exact instant ranges.


### Maintenance verification — 2026-11-14

Validated on Node 22.23.4/npm 11.21.1 after a clean `npm ci`: strict TypeScript
7 checks, ESLint, 1,519 passing tests (seven subprocess fixture placeholders
skipped), build, isolated live Electron 45.3.2 smoke and all Windows package
targets (NSIS, portable EXE, ZIP). Full and production npm audits both reported
zero vulnerabilities. No first-party source file exceeds 1,500 lines.

The real installed update 2.3.1 → 2.3.2 passed in Windows Sandbox, including bad
SHA-512 rejection, retry, the live Install button, NSIS replacement, automatic
relaunch, retained settings and byte-identical canonical usage after the settled
baseline. The updated System UI reported 2.3.2/Installed/Up to date; its final
check found no newer version. Missing old blockmap metadata exercised the real
full-download fallback. Differential patch download itself was not validated.
Both fixture ASARs matched 170 current runtime files. The standard package build
retains the GitHub provider; guest-local feed configuration is fixture-only.

This run's local evidence is `package-output/update-smoke/results-1794671170124/`
(`result.json`, `verified.json` and the checksum-error/ready/updated screenshots).
These disposable files are ignored by Git. No public release was published and
no host installation was replaced. GitHub/CDN delivery, signing and SmartScreen
remain outside this isolated validation.


### Renderer and module maintenance — 2026-11-15

The real Electron smoke now includes reverse-order analytics responses,
invalidation during an outstanding request, literal markup in update errors and
versions, distinct sub-dollar cost-axis labels, and retained settings drafts.
The tests intercept only fixture analytics responses; provider polling remains
disabled. Screenshots include `analytics-request-order.png` and
`system-literal-update-error.png` under `package-output/smoke/`.

`npm run typecheck` checks application/tests plus the renderer IPC helper and
analytics data loader with `checkJs`. Compile-only IPC checks reject unknown
channels, invalid date arguments and nonexistent response fields. Other legacy
renderer scripts remain JavaScript and are covered by unit/live tests.

`npm run test:coverage` produces text, HTML and JSON summaries in ignored
`coverage/`. Its scope is authentication, portable persistence/archive modules,
updater orchestration/state and shared activity metrics; it is not whole-app or
real-Electron coverage. Token refresh tests mock persistence and HTTP. Updater
unit tests mock Electron/updater events and timers; installed acceptance remains
the separate Windows Sandbox test above.


Final validation on 2026-11-15: clean npm ci, strict application/test/renderer
checks, ESLint, 1,545 passing tests (seven child-fixture placeholders skipped),
coverage with 92.32% lines and 83.38% branches in the selected scope, build and
isolated Electron 45.3.2 smoke all passed. The latest renderer regressions include
active-view reload after settings invalidation and rendering prefetched replacement
data on tab reentry. NSIS, portable EXE and ZIP builds succeeded. Both npm audits
reported zero known vulnerabilities.

The installed Sandbox test passed installation, bad SHA-512 rejection,
valid retry/download, the real install action, automatic relaunch and retained
settings/usage. Its two fixture installers contain 183 runtime files matching the
current build/source, allowing text line-ending normalization. Public delivery,
code signing and SmartScreen reputation remain outside this fixture test.

### Final review verification — 2026-11-15

After the final review corrections, `npm run verify` passed on Node 22.23.4/npm
11.21.2: application/test/renderer typechecks, lint, 1,556 tests and build. Seven
child-fixture placeholders remain intentionally skipped. Coverage passed with
92.37% lines and 83.57% branches in the selected scope described above. Both full
and production-only npm audits reported zero known vulnerabilities.

The real Electron smoke passed all seven tabs at both window sizes, compact and
onboarding views, request-order/cache-invalidation regressions, literal update
markup and retained settings drafts. NSIS, portable EXE and ZIP packaging passed.
All runtime source modules are below 1,000 lines; the largest is 988 lines.

The final installed Sandbox acceptance also passed checksum rejection, retry,
download, installation, automatic relaunch, retained settings and canonical usage,
and the final no-newer-update check. Both fixture installers matched 183 runtime
files. Evidence is in `package-output/update-smoke/results-1794703161632/`, including
`result.json`, `verified.json`, `rejected-checksum.png`, `ready-to-install.png` and
`updated-system.png`. This remains a guest-local feed test with the public-delivery,
signing and SmartScreen boundaries stated above.

Review findings and their regression coverage are recorded in
`docs/reviews/2026-11-15-maintenance-final-review.md`.

### Large-history performance and retention

Build first with the declared Node/npm versions, then run from the repository root:

```powershell
node --expose-gc tools/benchmark-store.cjs
node --expose-gc tools/benchmark-pipelines.cjs 250000
node --expose-gc tools/benchmark-cache-churn.cjs
node --expose-gc tools/soak-runtime.cjs 30 100000
node tools/electron-soak.cjs 30
```

All inputs and homes are synthetic and disposable. The pipeline test reads real
JSONL files, uses deterministic local price enrichment, exports a portable ZIP,
stages it over an existing large destination with a backup, applies it and checks
canonical event equality through the same previously warmed destination store.
Store tests also check insert/update/existing counts and canonical result hashes.

`compare-write-performance.cjs <baseline-dist>` alternates three fresh processes
per version/workload at 100,000 and 250,000 events. The baseline must be built with
the same compiler/dependencies/runtime. Its parent directory needs the matching
`package.json`, as in a normal checkout/build. `QB_BENCHMARK_DIST` also selects a
compiled tree for individual store/pipeline/cache-churn runs. Run timing comparisons
without concurrent QuotaBar tests, builds or soak processes. See PERFORMANCE.md
for timing boundaries, measured values and limitations.

The runtime soak repeatedly mutates usage, reads daily rows, rotates source files,
loads/invalidates main and renderer request caches and rotates asynchronous logs.
It checks canonical totals, cache hits/capacity, final log delivery, file limits
and heap retention after garbage collection and invalidation. Its renderer cache
is run as the real module in a VM with a local IPC substitute; actual IPC and
workers are covered by the separate real Electron soak.

The Electron soak opens the real dashboard with 100,000 events, alternates both
window sizes and seven tabs, sends worker queries and simulates ingestion updates.
It samples main/renderer heaps, RSS, DOM nodes and Chart.js instances and rejects
renderer errors or continuing heap growth after warmup. It never starts provider
polling or opens the host installation. The test disables background animation
throttling for its own window and restores it if minimized, so occlusion by another
acceptance window does not pause the active-use workload. This is not an idle-power
test. Failure diagnostics capture window state and a screenshot before cleanup.
Results/screenshots are ignored under
`package-output/performance-ingestion/`. Duration arguments are actual elapsed
minutes, not accelerated application time; a 30-minute pass does not establish
day-long production behavior. These manual load tests are not ordinary CI steps.

### Write/retention validation — 2026-11-15

Node 22.23.4/npm 11.21.2 passed strict application/test/renderer typechecking,
lint, 1,566 tests (seven child-fixture placeholders intentionally skipped), build
and selected-scope coverage: 92.37% lines and 83.52% branches. The ordinary real
Electron smoke passed both sizes, seven tabs, compact/onboarding and renderer
regressions. NSIS, portable EXE and ZIP packaging also succeeded.

The runtime and real Electron retention tests each passed 30 actual minutes with
100,000 initial events. Runtime: 897 cycles/90 appends, a bounded parse cache,
flat live post-GC heap, canonical rollup equality and intact final log delivery.
Electron: 180 cycles/18 appends, no renderer errors, six charts and 2,503 DOM nodes
after warmup. Detailed measurements and limits are in PERFORMANCE.md.

Two final isolated installed-update acceptances passed with the normal production
entry point (`dist/main/main.js`), not a diagnostic wrapper. Both observed the new
main process and version before verification, rejected the bad checksum, retried,
installed/relaunched and retained settings plus byte-identical usage. Both ASARs
matched 183 runtime files. Evidence directories are
`package-output/update-smoke/results-1794744035270/` and
`package-output/update-smoke/results-1794744316350/`, including `relaunch.json`,
`verified.json` and before/after usage snapshots. No public update was published.

Earlier Sandbox attempts during concurrent verification ended in automatic
startup before the usage comparison. A diagnostic run and both final unmodified
isolated runs passed; the earlier startup-abort cause was not established. Run
installed acceptance separately from timing/soak workloads for reproducible
results, and keep resource-saturated startup as a separate follow-up. This round
does not establish update reliability under resource saturation.

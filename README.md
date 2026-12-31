<p align="center">
  <img src="assets/icon.png" width="72" height="72" alt="QuotaBar icon">
</p>

<h1 align="center">QuotaBar for Windows</h1>

<p align="center">
  Know your AI spend at a glance — quota progress bars, API-equivalent costs, and usage history for Claude and Codex, right in the Windows tray.
</p>

<p align="center">
  <img src="logos/gh-hero.png" alt="QuotaBar's Windows tray menu showing Claude and Codex usage, reset times and API-equivalent costs" width="100%">
</p>

<p align="center">
  <a href="#requirements"><img alt="Platform" src="https://img.shields.io/badge/platform-Windows-0078D4"></a>
  <a href="https://www.electronjs.org/"><img alt="Electron 45" src="https://img.shields.io/badge/Electron-45-47848F"></a>
  <a href="https://www.typescriptlang.org/"><img alt="TypeScript 7.0" src="https://img.shields.io/badge/TypeScript-7.0-3178C6"></a>
  <a href="https://vitest.dev/"><img alt="Vitest" src="https://img.shields.io/badge/tests-Vitest-6E9F18"></a>
  <a href="#license"><img alt="License MIT" src="https://img.shields.io/badge/license-MIT-green"></a>
  <a href="https://deepwiki.com/spiral023/QuotaBar"><img alt="Ask DeepWiki" src="https://deepwiki.com/badge.svg"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a>
  &middot;
  <a href="#supported-clients">Clients</a>
  &middot;
  <a href="#provider-data">Provider Data</a>
  &middot;
  <a href="#data-lifecycle">Data Lifecycle</a>
  &middot;
  <a href="#dashboard-and-reports">Dashboard</a>
  &middot;
  <a href="#models-tab">Models</a>
  &middot;
  <a href="#cost-tracking">Cost Tracking</a>
  &middot;
  <a href="#development">Development</a>
  &middot;
  <a href="#security-and-privacy">Security</a>
</p>

QuotaBar sits in the Windows system tray, reads credentials and usage logs from known local CLI paths, and surfaces quota windows, cost analytics, usage history, and reset notifications without leaving your workflow.

> QuotaBar does not scan your disk for credentials. It reads only known provider paths and redacts sensitive values before logging.

## Installation

**Direct downloads** — these links always serve the latest version:

| Download | Link | Notes |
| --- | --- | --- |
| Installer (recommended) | **[quotabar-installer.sp23.online](https://quotabar-installer.sp23.online)** | NSIS setup, built-in auto-update |
| Portable | **[quotabar-portable.sp23.online](https://quotabar-portable.sp23.online)** | Single `.exe`, no installation — update manually |
| ZIP (locked-down PCs) | **[quotabar-zip.sp23.online](https://quotabar-zip.sp23.online)** | Extract the ZIP and run `QuotaBar.exe` from the extracted folder. Use this when the portable `.exe` is blocked from running out of `%TEMP%`. |

1. Download the installer (or the portable build) from the links above.
2. Run it — Windows may show a SmartScreen prompt since the app isn't signed; click **More info → Run anyway**.
3. QuotaBar starts automatically and appears in the system tray.

**Updates** are built in for the installer. Check for new versions in **System → Updates** — the update downloads in the background and is applied on the next restart.

## Highlights

| Tray-first monitoring | Usage analytics | Privacy-aware by design |
| --- | --- | --- |
| Stacked per-provider progress bars in the Windows tray. | Daily, weekly, monthly, and session-level reports. | Credentials read only from known provider paths; sensitive values redacted from logs. |
| 5-hour and weekly quota windows where provider data is available. | API-equivalent USD costs, token totals, cache usage, and subscription factor. | Unofficial provider endpoints are isolated and handled defensively. |
| | Per-model breakdown: cost share, cache efficiency, adoption timeline, and price/intelligence scatter. | |

## How It Works

```mermaid
flowchart LR
  A[Claude CLI] --> D[QuotaBar]
  B[Codex CLI] --> D
  C[Local JSONL logs] --> D
  D --> E[Tray progress bars]
  D --> F[Dashboard and reports]
  D --> G[Notifications]
  H[LiteLLM pricing] -. online .-> D
```

## Requirements

**For end users:**

- Windows
- Claude CLI login, Codex CLI login, or both
- Local provider usage logs for historical cost and report data

Node.js is **not** required — the installer bundles its own runtime.

**For development (building from source):**

- Node.js 22 (see `.nvmrc`) and the npm version in `package.json`

> **Early MVP:** Provider quota data depends on unofficial endpoints that may change without notice. QuotaBar handles failures defensively and keeps stale data visible when live refreshes fail.

## Quick Start

```powershell
npm ci
npm run build
npm run dev          # Electron opens with a tray icon in the system tray
```

To create a Windows installer and portable artifacts:

```powershell
npm run package      # Output written to package-output/
```

Build output (compiled JS) is written to `dist/`.

## Authentication

Sign in with the local CLI tools first:

```powershell
claude login
codex login
```

QuotaBar reads Claude and Codex logins from known provider paths.

| Provider | Credential path |
| --- | --- |
| <img src="logos/claude.png" width="18" alt="Claude logo"> Claude | `~/.claude/.credentials.json` |
| <img src="logos/codex.png" width="18" alt="Codex logo"> Codex | `${CODEX_HOME:-~/.codex}/auth.json` |

`CLAUDE_CONFIG_DIR` and `CODEX_HOME` may contain comma-separated roots. QuotaBar deduplicates existing roots and combines usage data from them.

### Additional accounts

Open **Settings → Additional accounts** to opt in. Each switch starts off and resets to off on portable import. Open **Live** to see the readings.

- **Claude and Codex accounts** checks up to four additional logins per provider from the directories in **System → Data roots**. QuotaBar skips duplicate credentials and recognized logins. Two people can share a workspace. Renew expired logins in the corresponding CLI. Account anonymization hides email addresses and local names.
- **OpenRouter key usage** reads [usage and remaining limits for the current key](https://openrouter.ai/docs/api_reference/limits) using `OPENROUTER_API_KEY`. A key limit can differ from the account balance.
- **DeepSeek balance** reads the [available balance](https://api-docs.deepseek.com/api/get-user-balance/) using `DEEPSEEK_API_KEY`. The provider supplies the currency.

Choose **Refresh** next to one login to check it separately. Each login has its own request timeout and rate-limit cooldown. **Last success** shows when QuotaBar last received a reading. After a temporary failure, **Stale** marks the previous values until a new reading succeeds. An expired CLI login clears its previous reading. These readings are held in memory only. If a provider asks you to wait, the row shows when you can retry.

Set optional keys in the app's environment and restart QuotaBar after changing them. Additional accounts refresh while their section is visible. A pinned additional account can also refresh in the background while its source is enabled.

### Pin a login in the tray

Select a verified account name in **Live**. Enter a local name if privacy settings permit it, choose **Pin this account in the tray** and save. Choose **Settings → Additional accounts → Unpin** to remove a pin, even if the login has disappeared. Only one login can be pinned. If the matching login is unavailable, the pin shows that state until it returns or you change the pin.

Pinning adds a separate row. Both primary providers stay visible. Your CLI login, quota alerts and forecast source stay the same. The local names and pin in `live-accounts.json` stay on this device. History combines activity across roots and sign-ins. Renaming or pinning a login leaves past activity and costs unchanged.

## Supported Clients

QuotaBar is **path-based, not client-based** — it doesn't care which app produced the data, only that the data lands in the known provider directories (`~/.claude`, `~/.codex`). Any client that writes its credentials and usage logs there is automatically supported.

| Client | Live quota | History / cost | Notes |
| --- | --- | --- | --- |
| <img src="logos/claude.png" width="16" alt="Claude"> Claude CLI | ✅ | ✅ | Reference client. Writes to `~/.claude`. |
| <img src="logos/claude.png" width="16" alt="Claude"> Claude Code VS Code extension | ✅ | ✅ | Same Claude Code engine — shares `~/.claude`. |
| <img src="logos/claude.png" width="16" alt="Claude"> Claude Desktop app (Code tab) | ✅ | ✅ | Code sessions write transcripts to `~/.claude/projects`. |
| <img src="logos/codex.png" width="16" alt="Codex"> Codex CLI | ✅ | ✅ | Reference client. Writes to `~/.codex`. |
| <img src="logos/codex.png" width="16" alt="Codex"> Codex Windows app | ✅ | ✅ | Uses `~/.codex` (`auth.json` + `sessions/` or `archived_sessions/`). |
| <img src="logos/codex.png" width="16" alt="Codex"> Codex IDE extension | ✅ | ✅ | Uses `~/.codex` (`auth.json` + `sessions/` or `archived_sessions/`). |

Two boundaries to keep in mind:

- **Custom directories.** If a client uses a non-default home, point QuotaBar at it via `CLAUDE_CONFIG_DIR` / `CODEX_HOME` (comma-separated roots are merged). QuotaBar does not scan the disk for other locations.
- **Live quota vs. history are independent.** History only needs usage logs, including archived and Zstandard-compressed Codex rollouts. Live quota bars additionally need a valid `.credentials.json` / `auth.json` at the known path.

Check for `.jsonl` files under `~/.claude/projects/` or `.jsonl` and `.jsonl.zst` files under `~/.codex/sessions/` and `~/.codex/archived_sessions/`.

## Provider Data

| Provider | Live quota source | Historical cost/report source |
| --- | --- | --- |
| <img src="logos/claude.png" width="18" alt="Claude logo"> Claude | `~/.claude/.credentials.json` plus OAuth usage endpoint | `~/.config/claude/projects/**/*.jsonl`, `~/.claude/projects/**/*.jsonl` |
| <img src="logos/codex.png" width="18" alt="Codex logo"> Codex | `${CODEX_HOME:-~/.codex}/auth.json` plus usage endpoint | `${CODEX_HOME:-~/.codex}/{sessions,archived_sessions}/**/*.jsonl` and `*.jsonl.zst` |

Claude and Codex quota windows are fetched through unofficial provider endpoints. Those integrations are isolated in provider/auth modules and are treated as best-effort data sources.

> **⚠️ Providers delete their usage logs over time.** QuotaBar can only see logs a provider still keeps on disk. **Claude** removes session transcripts older than `cleanupPeriodDays` (**default: 30 days**) — raise it in `~/.claude/settings.json` (e.g. `{ "cleanupPeriodDays": 1095 }` for ~3 years) to keep more. **Codex** currently keeps all sessions, but the same rules apply if that ever changes. See [Data Lifecycle](#data-lifecycle) for how QuotaBar makes history permanent despite this.

## Data Lifecycle

**System → Portable data → Review history** compares local logs with stored usage offline. It shows gaps within each provider's stored period, possible copies, changed counts, incomplete sources and comparable prices. You can cancel at any time. The review leaves the files untouched. An upgrade protects existing history from automatic backfills and repricing. See [History review](docs/usage-verification.md#history-review) for coverage and limits.

Providers (Claude, Codex) write raw usage logs locally and **delete them after a while** (Claude: 30 days by default). QuotaBar treats those files as ingestion-only sources: it incrementally converts new or changed records into the portable usage store under `%USERPROFILE%\.quotabar-win\usage\`. Dashboard, History, Models, Analytics, and Reports read the portable store, not the provider logs. An ingested event survives after the provider removes its original log.

```mermaid
flowchart TD
  start([QuotaBar starts / hourly tick]) --> scan[Scan provider logs<br/>Claude + Codex JSONL]
  scan --> diff{File new or changed<br/>since last run?}
  diff -->|no| keep[Keep stored events]
  diff -->|yes| ingest[Sanitize and ingest events]
  ingest --> store[(Portable usage store<br/>immutable events)]
  keep --> store
  store --> ui[Dashboard · History · Models · Reports]
  gc[/Provider garbage collection<br/>deletes logs older than retention/]
  gc -.->|raw log removed| scan
  store -. already-aggregated days stay .-> store
```

What this means in practice:

| Scenario | What happens |
| --- | --- |
| **First start** | QuotaBar ingests everything the provider *still has on disk*. With Claude's 30-day default, that may be only the last ~30 days — anything older was already deleted by the provider and **cannot be recovered**. |
| **Daily use** | On each start and source change, QuotaBar checks only known provider roots and ingests new or changed events. |
| **A few days without QuotaBar** | On the next start, ingestion catches up **all missed events** as long as the provider has not deleted those logs. |
| **Provider deletes old logs (GC)** | Events already in the portable store remain intact. Events never ingested during the provider's retention window are lost. |

> **Takeaway:** Run QuotaBar regularly so provider logs are ingested before they expire. Raising `cleanupPeriodDays` widens that safety margin.

### Portable export and restore

Open **System → Portable data** and choose **Export data** to create a portable ZIP. The archive contains portable statistics, quota snapshots, machine-independent settings, notification state, and the manifest required to verify every entry. It never contains provider logs, `auth.json`, `.credentials.json`, application logs, caches, backups, or the source machine's ingestion paths.

System Import accepts only ZIPs created by **Export data**. Choose **Import data**, select a portable export ZIP, review the replacement warning, and confirm. Import is a replacement, not a merge: the archive's portable statistics and settings replace the corresponding local data. Before anything is replaced, QuotaBar creates and verifies a full timestamped backup in `%USERPROFILE%\QuotaBar Backups\`, then restarts to apply the staged import.

**Transfer compatibility.** Use the same QuotaBar version on both computers and make a fresh export before moving. This build accepts archive format 2 with usage schema 1. Earlier ZIPs are rejected before replacement. Updating in place preserves the existing monthly history and upgrades the local import index automatically. Avoid running older builds against the updated profile.

The automatic file is a private full same-machine safety backup used by recovery, not a portable import archive. It can contain application logs, caches, and target-local paths, so do not share it or import it into another Windows account. To restore one manually:

1. Fully quit QuotaBar, including its tray process.
2. Separately preserve the current `%USERPROFILE%\.quotabar-win\` directory so the restore can be reversed.
3. Extract the trusted automatic backup ZIP into a temporary directory.
4. While QuotaBar remains stopped, replace the contents of `%USERPROFILE%\.quotabar-win\` with the extracted backup contents.
5. Restart QuotaBar and verify the restored state.

Portable export archives are portable across Windows accounts. On import, saved Claude and Codex roots from the source account are removed; QuotaBar discovers only the target account's known provider paths. For example, importing a portable export created by Alice while signed in as Bob does not keep `C:\Users\Alice` as an active root.

## Dashboard and Reports

Click the tray icon to open the menu. Use the arrow keys to select an action, Enter to run it and Escape to close the menu. Choose **Open dashboard** for the main window. The top bar lets you refresh, pin the window or switch between dashboard and compact mode.

![Live dashboard with five-hour and weekly limits, reset countdowns and the top five models by cost](logos/gh-live.png)

*All screenshots use sample data. This Live view has the workload advisor and agent monitor hidden.*

- **Live** shows the quota windows each provider reports. Select a provider's arrow for forecasts, reset times and window budgets where available. Drag a provider card or focus it and use Alt with an arrow key to change the order.
- **Specific limits** lists model and feature windows separately. For example, Spark can be at 99% while general Codex usage is 33%. The tray highlights the highest specific limit from 80% used. High and critical notifications follow your alert rules. A model limit only applies to that model.
- **Balances** show the provider's units, any monthly cap and available reset or expiry dates. Prepaid credits, Claude extra usage and saved resets are separate. A missing amount stays unknown. An explicit zero remains visible.
- **Weekly quota** opens on **Remaining**. Switch to **Used** to see the same readings as consumption. The solid line stops at the last successful measurement. The dotted line represents even use through the week. The dashed forecast estimates the remaining balance at reset or when the limit will be reached. Gaps interrupt the measured line. A stale reading pauses the projection.
- **Settings → Public service status** is off by default. When enabled, Live checks the public [Anthropic](https://status.claude.com/) and [OpenAI](https://status.openai.com/) feeds every five minutes while visible. Select a service label to open its official page. These requests send no login or quota data. An incident can appear alongside a fresh reading. A failed quota request has its own source, last success and retry time when available.
- **Settings → Reduce polling when idle** is off by default. After ten minutes without computer or agent activity, a hidden dashboard and closed tray menu allow up to three times the selected interval, capped at ten minutes. At a two-minute interval, an alert may arrive up to four minutes later. Opening the dashboard or tray, or detecting new agent activity, immediately resumes a delayed check. Manual and resumed checks respect provider cooldowns. An explicit command-line interval keeps polling fixed.
- Select **Customize** on **Live** to hide costs and ROI on the provider cards, additional accounts, the workload advisor, the agent monitor or Quick stats and top models. Choose **Apply** to save. **Show all** restores visibility. Primary limits and quota warnings stay visible. Use each section's arrow to collapse it while keeping its header. QuotaBar remembers these choices across restarts. Compact Insights keeps its own Quick stats expansion state.
- **Workload advisor** compares the remaining weekly quota with your personal daily budget. Open **Daily budget** to set a weekly reserve and weekend weight. Suggestions identify a possible shortfall, parallel sessions or concentrated model spending. All recommendations run locally. You choose whether to act on them.
- **Saved resets** shows the inventory and next expiry when the provider supplies it. Hover over the row or focus it for the full list. Tracking is enabled by default and can be disabled in Settings. It requests optional account data at refresh time and never redeems a reset.
- **Live agent monitor** lists Claude Code and Codex sessions with recorded activity in the last 30 minutes. Expand it to see the last model and project, time since the last event, token rate, total tokens and estimated API cost. Activity can lag behind the provider logs.
- **Quick stats** shows the API equivalent, subscription return, active days, average session length and top models. Select 7 days, 30 days or all time. In compact mode, open **Insights → Quick stats**.
- **Analytics**, **Models** and **History** share provider, date range and resolution controls. Open the date range for presets or custom dates. Changes in the dialog take effect when you choose **Apply filters**.
- **Plans** keeps previous prices alongside active and scheduled subscriptions. Select **Change price from…** to close the previous period and start the new one at the same instant.
- **System** contains agent paths, data roots, portable data and updates. Use the gear in the footer for refresh, privacy, pricing and proxy settings.

## History Tab

**Chart** and **Table** show per-period costs and tokens from the portable usage store. Hover over or focus a token total to see input, output, cache reads and cache writes. **Projects** compares known API costs across the selected dates and providers. Expand a project to see its cost share, sessions, providers and models. Choose **View project history** to filter the chart, table and daily **Sessions** view. Use **Clear project filter** to return to all projects.

Select a daily bar or date to see which projects, sessions and models contributed to that day's cost. New entries with a recorded working directory distinguish projects with the same folder name. Older entries without an identifier retain their original grouping. With privacy mode off, expand a project and use **Local name** to give an identified project a name on this PC.

Choose **Time zone** for the calendar boundaries. Open **Insights** to inspect saved prices, compare offline rates or analyze completed Codex turns on demand. The comparison leaves historical costs untouched. See [Local reports and status](docs/local-reports.md) for examples and coverage limits.

![History showing daily output tokens split between Claude and Codex over 30 days](logos/gh-history.png)

An asterisk marks partial pricing. The known amount excludes missing prices, while the token count still includes the affected usage. QuotaBar hides ROI for incomplete totals. See [How QuotaBar calculates tokens and costs](docs/how-quotabar-calculates.md) for calculation rules and historical limitations.

| Capability | Details |
| --- | --- |
| Resolution | Hourly · Daily · Weekly · Monthly |
| Date range | Preset ranges (Last 7 d, 30 d, this week / month / year, all time) or custom since / until |
| Provider filter | All · Claude · Codex |
| Chart toggle | Switch between USD costs and token volumes (total, input, output, or cache) |
| Summary KPIs | Total API cost, per-provider split, total tokens |
| Table | Per-period rows with cost and all token-type columns |

Weekly buckets start on Monday.

### Export a report

In **History**, choose **Export → CSV** or **JSON** and pick the destination in the save dialog. Chart and Table export recorded periods at the selected resolution. Projects exports a row per project and provider. Sessions exports the selected day. The provider, date and project filters apply. Empty chart gaps are omitted.

The report includes token counts, models, known USD costs and a `partialPricing` flag. JSON also includes totals. Sessions have numbered labels. When the file contains projects, **Anonymized export** is the default. Choose **Include project names** to include folder labels or local project names and their short suffixes for that file only. This choice is independent of **Settings → Hide email addresses, aliases and project names** and resets for the next export. Unfiltered period reports omit project names and skip the prompt. Review the file before sharing it.

Choose **CSV · No costs** or **JSON · No costs** for usage counts without cost fields or pricing flags. To repeat a report from the terminal, run `node dist/reports/command.js --report --help` after building, or use `--report` with the desktop executable. See [report options](docs/local-reports.md#repeat-a-report).

## Terminal status

Run the [PowerShell script](tools/quotabar-status.ps1) from the repository root or use `resources\quotabar-status.ps1` beside the installed executable.

```powershell
.\tools\quotabar-status.ps1
.\tools\quotabar-status.ps1 -Provider codex -Json
.\tools\quotabar-status.ps1 -Provider codex -Detailed
.\tools\quotabar-status.ps1 -Provider codex -Snapshot
```

`-Detailed` includes measurement age and reset times. `-Snapshot` and the desktop `--status` option return versioned JSON with anonymous labels. See the [schema and local Home Assistant example](docs/local-reports.md#read-the-cached-quota).

The script reads primary five-hour and weekly usage from the local cache, makes no network requests and marks readings older than ten minutes as stale. Use `-Provider claude`, `codex` or `all` (default). For a [Claude Code status line](https://code.claude.com/docs/en/statusline), adapt the following setting to your script location.

```json
{
  "statusLine": {
    "type": "command",
    "command": "powershell.exe -NoProfile -NonInteractive -File \"C:/Tools/QuotaBar/resources/quotabar-status.ps1\" -Provider claude"
  }
}
```

## Models Tab

**Distribution** compares model usage over time. Expand **Model statistics** for totals, trends and rankings. **Benchmarks** compares scores and effective costs. Select a model in the chart or ranking for its breakdown. **Token types** shows token shares and costs across providers. In **Details**, select a model for usage dates and cache efficiency or choose **All 14 columns** to sort by any metric.

![Models showing daily output tokens by model and each provider's share](logos/gh-models.png)

## Analytics Tab

![Analytics overview with daily API-equivalent costs, provider shares and a breakdown of input, output and cache tokens](logos/gh-analytics.png)

| Section | Details |
| --- | --- |
| Overview | API-equivalent cost, token volume, session count, provider share and running ROI |
| Activity | Session time, active days, cache hit rate and per-session statistics |
| Patterns | Hourly heatmap or clock, weekday distribution and top days by cost or calls |
| Efficiency | Costs per active hour or session, top models and subscription return |
| Windows | Peak five-hour usage in the date range and long-term weekly or monthly window history |

Hourly reports show costs and tokens by hour. The ROI and session duration curves use daily data at that resolution. If prices are missing, QuotaBar labels known costs, counts all tokens and hides the affected ROI comparisons.

## Notifications

In **Alerts → Rules**, choose a category to edit thresholds, cooldowns and enabled rules. Global settings include quiet hours, minimum spacing and a test notification. Choose **Save changes** or **Discard** after editing.

Enable **Quota window → Reset credit expiring** to receive a reminder when a saved reset expires within 72 hours. The reminder is off by default. It requires saved reset tracking and a known expiry.

Under **Historical usage**, enable **Session token spike** for unusually fast token consumption. Under **Cost efficiency**, enable **Cache hit rate dropped** for sudden declines in prompt reuse. Both rules are off by default. You can adjust their thresholds and cooldowns. The monitor highlights unusual patterns even with desktop alerts off.

Other rules cover quota resets, approaching resets, high and critical usage, depletion forecasts, pace, missing plans and data freshness. Entries marked **Soon** are previews and cannot trigger notifications. **Alerts → History** shows recent notifications and lets you mute a rule immediately.

## Cost Tracking

QuotaBar reads local JSONL logs, fetches current model pricing from LiteLLM when online, and calculates API-equivalent costs in USD.

For historical API cost pricing, QuotaBar keeps compact local price epochs per model. Each event uses the latest locally observed epoch at or before its timestamp. Claude events with source `costUSD`, and values already stored in the portable usage store, remain authoritative. On older installations with no eligible local epoch, QuotaBar uses the current price for compatibility.

```text
subscription factor = API-equivalent cost (USD) / prorated subscription cost (USD)
```

QuotaBar prorates each plan over its active portion of the selected period, using the number of days in each month. `1x` means API-equivalent cost matches the subscription cost for that period. `10x` means API-equivalent cost is ten times the subscription cost.

Hover over or focus the information icon next to a provider’s cost in Live for the token breakdown in the active cost window. For the full calculation model, see [docs/how-quotabar-calculates.md](docs/how-quotabar-calculates.md).

## Development

I built QuotaBar entirely with AI assistance. Usage figures and cost estimates can be inaccurate, so double-check important numbers with your provider.

### Setup

```powershell
npm ci
```

### Commands

| Command | Purpose |
| --- | --- |
| `npm run dev:watch` | **Recommended for development** — TypeScript recompiles automatically on save, Electron restarts on changes |
| `npm run dev` | One-shot: build once and start Electron |
| `npm run build` | Compile TypeScript into `dist/` (required before running after TS changes) |
| `npm test` | Run the Vitest test suite |
| `npm run typecheck` | Strictly check application and test types |
| `npm run verify` | Typecheck, lint, tests and build |
| `npm run test:electron` | Run the isolated live Electron smoke test |
| `npm run package` | Build Windows installer and portable artifacts into `package-output/` |
| `npm run upload:ftp` | Upload artifacts from `package-output/` to the SFTP server (requires `.env`) |
| `npm run release:local` | **Full local release** — `package` + `upload:ftp` in one step |

### What needs a restart?

| Changed file | What to do |
| --- | --- |
| `src/renderer/**` (UI, HTML, CSS) | In the open window: **Ctrl+Shift+I** → `location.reload()` — no restart needed |
| `src/main/**`, `src/pricing/**`, `src/reports/**` (TypeScript) | `npm run build` or use `npm run dev:watch` (auto-restarts) |

### Development workflow

`npm run dev:watch` is the fastest inner loop: it runs `nodemon` with a full build before each restart, so the sandboxed preload is always bundled. Electron restarts after source changes. For renderer-only changes, skip the restart entirely with `location.reload()` in DevTools.

See [Architecture](docs/architecture.md) for process boundaries, module ownership, cache rules and lock ordering.

## Project Structure

```text
src/
|- main/       Electron lifecycle, tray menu, notifications, autostart, backfill
|              └─ modelsData.ts  per-model aggregation (backfill + live-tail merge)
|- providers/  Claude and Codex live usage providers
|- auth/       Credential parsing, JWT helpers, token refresh
|- usage/      Refresh loop, snapshot store, reset detection, bonus detection, pace
|- pricing/    JSONL readers, cost calculators, LiteLLM fetcher, subscription factor
|- reports/    Hourly, daily, weekly, monthly, and session report aggregation
|- config/     Paths, settings, first-run prompt
|              └─ model-benchmarks.json  bundled Intelligence and Coding Agent scores
|- icon/       Tray icon progress bars
`- shared/     Redaction, shared error types, model name normalisation
renderer/tabs/
|- live.js             Live quota view
|- history.js          History tab UI
|- models-calc.js      Pure calc helpers (UMD — runs in browser and Vitest)
|- models.js           Models tab UI
|- analytics.js        Analytics tab UI
|- plans.js            Subscriptions tab UI
|- notifications.js    Notifications tab UI
`- system.js           System / data management tab UI
```

## Security and Privacy

| Protection | Implementation |
| --- | --- |
| Credential scope | Claude and Codex use known paths. Optional OpenRouter and DeepSeek keys come from the app environment. |
| Log safety | Tokens, cookies, authorization headers, and JWTs are redacted before logging |
| Disk access | QuotaBar does not scan the disk for auth files |
| Portable archives | Provider credentials, provider logs, machine-specific ingestion paths, app logs, caches, and backups are excluded |
| Provider isolation | Unofficial endpoints are kept inside provider/auth modules and handled defensively |

## Release & Auto-Update

Installed builds update automatically through GitHub Releases metadata.

### Refreshing model benchmarks

Run `npm run benchmarks:import` after refreshing the sibling AI Atlas checkout.
The importer reads `../ai-company-os/monitor/atlas-current.json` and verifies Intelligence
variants against `monitor/.local/artificial-analysis/api-v<VERSION>/<DATE>.json` in that checkout.
It uses no credentials or network requests. Review the diff in `src/config/model-benchmarks.json`.

Each import replaces both score tables. Only current measurements count. A change of
Intelligence Index version can reduce coverage. Never fill gaps from another version,
the Atlas history, or its QuotaBar-derived `average`. Multiple Intelligence variants
are averaged from high through persistent. Coding uses the single agent configuration
recorded by Atlas and can cover different models.

`npm version` refreshes and stages the snapshot for the release commit.
`npm run release:local` refreshes it before packaging. Both use the bundled snapshot
when the local Atlas file is absent. Invalid data, older versions or dates, and a
missing or inconsistent API catalog stop the import before either table is replaced.
Ordinary builds, CI and the installed app use only the committed snapshot.

### Publishing a release

```powershell
git checkout main
git pull
npm version patch        # bumps package.json, creates commit + tag vX.Y.Z
git push --follow-tags   # triggers the GitHub release workflow
```

Use `npm version minor` or `npm version major` for larger bumps.

`git push --follow-tags` starts the GitHub Actions release workflow. It builds the Windows artifacts, uploads the installer and auto-update metadata to a draft GitHub Release, publishes the completed release, and then uploads the same builds to the SFTP server behind the stable download links. Both workflow jobs must pass for a complete release. The optional `npm run release:local` command is a manual build/SFTP fallback; it reads credentials from `.env` as described in `.env.example`.

Installed clients check for updates on startup and every 6 hours. An available update is downloaded silently and installed on the next app exit. The tray menu also shows "Update ready — restart now" when an update is waiting.

### Stable download links

The IONOS download directory has a persistent [`.htaccess`](tools/quotabar.htaccess) that sends `Cache-Control: no-store` for `QuotaBar-Setup.exe`, `QuotaBar-portable.exe` and `QuotaBar.zip`. Versioned files remain cacheable. Keep this file when migrating the directory. On a new server, install it as `.htaccess` alongside the downloads, merging any existing rules. Clear previously cached copies of those three URLs once when adopting the policy.

After each upload, the release workflow and `npm run upload:ftp` follow the three public links without cache-busting parameters. They check the cache policy and compare each download's SHA-256 with the corresponding versioned build. To repeat the check without uploading, run `node tools/verify-downloads.mjs <directory>` with the exact release files for the version in `package.json` (defaults to `package-output`). Rebuilding locally can produce different checksums.

### Developing alongside the installed build

The installed build and `npm run dev` share the same data directory (`%USERPROFILE%\.quotabar-win\`) and the same single-instance lock. Therefore:

- **Before `npm run dev`:** Exit the installed build from the tray (right-click → Exit).
- **Then:** Start the dev instance as usual.

Both instances cannot run at the same time.

### SmartScreen

Builds are not code-signed. On first launch Windows may show "Windows protected your PC" → "More info" → "Run anyway".

## License

MIT

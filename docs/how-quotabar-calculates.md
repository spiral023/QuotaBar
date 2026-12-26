# How QuotaBar calculates tokens and costs

QuotaBar reads local JSONL files written by Claude Code and Codex CLI and derives token totals, API costs, and the subscription factor from them. This document describes the full calculation pipeline.

---

## Data sources

| Provider | File path | Format |
|---|---|---|
| Claude | `~/.claude/projects/**/*.jsonl` | One JSON line per assistant message |
| Codex | `~/.codex/{sessions,archived_sessions}/**/*.jsonl` | One JSON line per token-count event |

The live cards read local provider logs. The portable importer tracks file changes and stores usage separately from quota snapshots. History, Models and Analytics use the portable store. The provider reports the current quota directly, independently of local token counts.

---

## Claude: token counting

### Which lines are counted?

QuotaBar looks for a dated message with usage counts. It also recognizes messages inside progress records. A separate `advisor_message` iteration contributes usage under its own model. Other iterations are normally represented by the main counters. A typical entry looks like this.

```json
{
  "type": "assistant",
  "timestamp": "2026-05-26T08:00:00Z",
  "message": {
    "id": "msg_abc123",
    "model": "claude-sonnet-4-6",
    "usage": {
      "input_tokens": 1200,
      "output_tokens": 450,
      "cache_creation_input_tokens": 800,
      "cache_read_input_tokens": 42000
    }
  }
}
```

### Deduplication

After automatic compaction, a continued transcript can contain a copy with zeroed main counters and the original iterations. If the main input and output are explicitly zero, both cache counts are zero and a regular message iteration still reports usage, QuotaBar skips that copy including its advisors. An advisor alone does not establish a copy.

The reader groups repeated snapshots by request ID and message ID. It prefers a primary message over a sidechain replay and a direct record over a nested copy. Among equivalent candidates it favors the larger usage count. Within a session, a fuller streaming snapshot keeps the earliest timestamp so it can update the existing event.

Without a request ID, the reader uses the session, message ID and timestamp. It also recognizes linked fragments with matching input counts and model. A reused message ID alone cannot establish that two calls are the same.

For incremental imports, the local index retains short hashes of request ownership, including while pricing is pending. This index stays on the machine. Removing a log does not remove its imported history. Earlier imports without this index can still contain duplicates.

### Token fields

| UI field | JSONL field | Meaning |
|---|---|---|
| INPUT | `input_tokens` | Fresh, uncached prompt tokens |
| OUTPUT | `output_tokens` | Generated response tokens |
| CACHE + | `cache_creation_input_tokens` | Tokens newly written to the cache |
| CACHE ▷ | `cache_read_input_tokens` | Tokens read from the cache (cheaper) |
| TOTAL | Sum of all four | All processed tokens |

An explicit cache write count takes precedence, including zero. If it is absent, QuotaBar adds the five-minute and one-hour counts in `cache_creation`. When every regular message iteration supplies a split, their sum takes precedence over the parent split, which can describe only the first message. Advisor writes stay with the advisor model. QuotaBar uses the model's cache write rate for both durations.

```
TOTAL = INPUT + OUTPUT + CACHE+ + CACHE▷
```

Important: `input_tokens` in Claude JSONL contains **only** the fresh, uncached portion. Cache reads are reported exclusively in `cache_read_input_tokens`.

### Time-window filter

The live reader resolves copies before filtering by the configured [cost window](#cost-window). A fuller copy from the next day can update a request that started on the previous day.

---

## Claude: cost calculation

Costs are calculated in two steps:

**Step 1 — entries with a `costUSD` field:**  
Newer Claude Code versions write a `costUSD` value directly into each JSONL line. These values are summed directly.

**Step 2 — entries without `costUSD`:**  
For older entries without `costUSD`, QuotaBar fetches model prices from the [LiteLLM pricing table](https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json) (or from a local cache in offline mode) and calculates per model:

```
cost = INPUT  × input_cost_per_token
     + OUTPUT × output_cost_per_token
     + CACHE+ × cache_creation_input_token_cost
     + CACHE▷ × cache_read_input_token_cost
```

The four categories are separate. A cache write can have a different rate from a cache read. A recorded `costUSD` of zero counts as a known amount. If a cost needs calculation, the reader passes the recorded speed tier to the pricing calculator. A model-less Claude entry in the live estimate uses the snapshot model if available, then `claude-sonnet-4-5`.

### Missing prices

A missing price leaves the tokens in the totals. The live badge shows **Pricing unavailable** when no positive cost is known or **Partial pricing** alongside the known amount. Focus or hover over the badge to see the affected models. **No logs available** means there were no usage records in the window.

History marks incomplete amounts with an asterisk. Model tables omit affected effective rates. Cost rankings show positive known spending for named models. The analytics chart disables ROI when the selected provider or combination has incomplete prices. Selecting a fully priced provider enables it again.

---

## Codex: token counting

### File format

Codex CLI writes two relevant line types:

```json
{ "type": "turn_context", "payload": { "model": "gpt-5.5" } }

{ "type": "event_msg", "timestamp": "2026-05-26T08:00:00Z",
  "payload": { "type": "token_count", "info": {
    "last_token_usage": {
      "input_tokens": 45000,
      "cached_input_tokens": 42000,
      "output_tokens": 380,
      "reasoning_output_tokens": 0,
      "total_tokens": 45380
    }
  }}}
```

### Cumulative vs. delta counting

Codex writes either cumulative session totals (`total_token_usage`) or per-turn counts (`last_token_usage`). QuotaBar handles both:

- A repeated cumulative count is ignored even when the previous per-turn count appears again.
- Otherwise, a supplied `last_token_usage` is the delta. When only `total_token_usage` is available, the reader subtracts the previous counters and clamps each difference at zero.
- An invalid timestamp excludes that event. Reading its cumulative counters still advances the baseline so that the next valid turn does not absorb its usage.

### Automatic compaction

Codex can report a compaction request separately from its ordinary counters. QuotaBar pairs a `token_usage_record` with a `compacted` marker in the same rollout by response ID, in either order. If an advancing count between the record and marker already matches the request usage or its thread total, only that count contributes. Otherwise the separate request uses its own timestamp, the recorded model or current context, and the active service tier. It leaves the cumulative baseline unchanged. Copies of the separate request share an identity across rollouts. Only a hash of the response ID is stored.

### Token fields

In Codex JSONL, `input_tokens` contains the **total** of all prompt tokens — including the cached portion. QuotaBar converts internally:

| UI field | Calculation | Meaning |
|---|---|---|
| INPUT | `input_tokens − cached_input_tokens − cache_write_input_tokens` | Fresh prompt tokens, clamped to zero |
| CACHE ▷ | `cached_input_tokens` | Cache reads |
| CACHE + | `cache_write_input_tokens` | Cache writes when reported |
| OUTPUT | `output_tokens` | Generated tokens, including reasoning |
| TOTAL | `total_tokens` or `input_tokens + output_tokens` | Reasoning is already part of output |

Portable reports sum fresh input, cache reads, cache writes and output.

The reader also accepts `cache_read_input_tokens` and `cache_creation_input_tokens` as aliases. Each input token contributes to only one category, with reads taking precedence over writes.

Both providers therefore mean the same thing by INPUT: *fresh, uncached tokens*.

### Model detection

The event model takes precedence over the current turn context. The reader falls back to `gpt-5` when neither identifies a model.

### Forks and subagents

An explicit parent in session metadata and thread markers can identify a replay of earlier activity. QuotaBar excludes a bounded replay while retaining the cumulative baseline for the child's own work. If the markers do not establish both boundaries, the reader keeps the events. Two independent requests at the same instant remain distinct.

---

## Codex: cost calculation

```
cost = INPUT  × input_cost_per_token
     + CACHE▷ × cache_read_input_token_cost  (fallback to input rate)
     + CACHE+ × cache_creation_input_token_cost  (fallback to input rate)
     + OUTPUT × output_cost_per_token
```

QuotaBar scans active and archived Codex sessions. When both folders in the same Codex home contain the same rollout filename, the active file takes precedence.

Recorded thread settings apply to subsequent turns. Priority and fast select fast pricing. Default and standard select standard pricing. When there is no recognized recorded tier, the configured Codex tier supplies the fallback. Pending pricing retains an explicit tier for later retries.

Flex uses the model's positive LiteLLM Flex multiplier for all cost components. If it is unavailable, the tokens still count and the cost is marked incomplete. When a later price snapshot supplies the missing multiplier, QuotaBar uses the first such observation with the original base rates. Previously stored complete costs are preserved.

| Log model | Pricing lookup |
|---|---|
| `gpt-5-codex-mini` | `gpt-5.1-codex-mini` |
| `gpt-5.3-codex` | `gpt-5.2-codex` |

---

## Cost window

QuotaBar filters token data to a configurable time range. The `costWindow` setting controls the start point:

| Mode | Start point | `windowDays` |
|---|---|---|
| `7d` | Now − 7 days | 7 (fixed) |
| `30d` | Now − 30 days | 30 (fixed) |
| `all` | Epoch (1970-01-01) | Actual span from the data |

The live cost factor uses the same cutoff for usage and subscription costs. In `all` mode the charge starts at the first usage event. The displayed span is rounded up to whole days and is zero when there are no events.

The live 7-day window covers the last 168 hours. Calendar reports group timestamps in the selected time zone. The local calendar can have a 23-hour or 25-hour day. On 25 October 2026 in Vienna, 00:15 UTC and 01:15 UTC both read 02:15 locally. Hourly reports label them `02:00 A UTC+02:00` and `02:00 B UTC+01:00`. The daily amount includes both.

---

## Provider cards and Quick Stats

The provider cards use rolling 168-hour or 720-hour windows over available provider logs. Quick Stats uses the portable history for seven or thirty local calendar days including today. The first partial day and archived events can therefore cause a difference even when all prices are known.

Hover over or focus the period badge on a provider card to check its time window. The information icon in Quick Stats describes the stored history interval.

---

## History tab: cost and token chart

The History tab shows a stacked bar chart (Claude + Codex) per period. The **Cost / Tokens** toggle switches between two views:

- **Cost:** API cost in USD per period
- **Tokens:** Token volume per period — selectable between total, input, output, and cache (= CACHE+ + CACHE▷)

The Y-axis and tooltips adjust automatically (USD vs. token units). Available resolutions: hourly, daily, weekly, monthly.

Hover over or focus the Tokens tile to see the breakdown into fresh input, output, cache reads and cache writes. The table and chart combine both cache categories.

In the daily view, select a bar or date to see projects in descending order of known spending. Expand a project to see its sessions, then expand a session for model details. A session crossing midnight contributes only the events on the selected day. Cache share is the sum of cache reads and writes divided by total tokens. The provider filter applies to the whole day.

Project labels use the folder name. Equal folder names can share one group. With anonymization enabled, the application replaces project and session identifiers before sending the report to the dashboard. History and the live agent monitor share project numbers for the current app run. Session numbers in daily details are local to the project and day.

**Projects** groups sessions by folder across the full date range, independent of chart resolution. Each share uses the known API equivalent for the entire selection as its denominator. Missing prices contribute tokens and no cost. When the denominator is zero the share is unavailable. A project filter applies before aggregation and matches exact folder names. Unattributed records appear under **Unknown project**.

## Personal daily budget and workload advisor

The advisor shows percentages of each provider's weekly quota. The starting point is the first successful weekly reading of the local calendar day. Hover over the usage text or focus it to see the observation time. Earlier usage is already reflected in the remaining quota. QuotaBar cannot reconstruct how much of it happened before the first observation today. A different account, plan, weekly cycle or a drop in usage starts a new baseline. A restart can reuse the local baseline after a fresh reading confirms the same cycle.

The daily target is the weekly quota remaining at the baseline minus the configured reserve, multiplied by today's share of the remaining day weights. Weekdays weigh one. The weekend weight defaults to 100% and the reserve to 0%. The final day is prorated to the local reset time. Unspent quota and overspending affect the next day's starting balance until the provider resets it. For example, with 70% remaining, a 10% reserve, and three equally weighted days, today's target is 20% of weekly quota. Spending 7 percentage points leaves 13 for today.

The advisor ignores stale, unsuccessful or over-ten-minute-old quota readings. If the daily allowance is exhausted or a provider window is projected to run out before reset, it can suggest another provider. That provider must have a positive allowance, valid reset times, no projected shortfall and less than 80% used in every reported five-hour and weekly window. Task compatibility remains a user decision. QuotaBar never routes tasks.

A session spike or at least three recently active sessions for the same project prompts a check for repeated work. If all recent prices are available, a model with at least $5 and half of the 30-minute API equivalent prompts a model review. These estimates do not measure subscription charges or imply a particular model is interchangeable.

### Saved resets

The optional inventory is separate from monetary credits and observed bonus resets. Tracking uses the existing provider account during a live refresh. The [Claude provider](../src/providers/claude.ts) requests grant details alongside the quota windows. Only active, unpaused grants with remaining resets are counted. The [Codex provider](../src/providers/codex.ts) makes a separate read-only inventory request when the usage summary lacks a complete list of expiry dates. An unavailable inventory is distinct from a confirmed zero. No grant IDs are retained and no redemption requests are made.

The next expiry is displayed in local time. Each known expiry is included in the tooltip. An optional desktop reminder for the next expiry within 72 hours respects quiet hours, spacing and provider cooldown. The snapshot cache omits the inventory. Notification state retains the last reminded expiry to suppress duplicates.

## Live agent monitor and session alerts

The visible monitor checks the local store every 15 seconds. The source files are ingested separately, so a change can take longer to appear. Each row represents a provider and session with usage in the last 30 minutes. The project and model come from the most recent event. The span runs from the first to the last observed event inside that window. Sessions seen in the last two minutes are highlighted. There is no process inspection or inference about approval prompts or loops.

Token totals include fresh input, cache reads and writes, and output. Reasoning is already part of output. Rates divide the last five minutes of tokens by five. The reference rate uses the preceding 15 minutes. Both detectors require at least three recent events spanning a minute and five earlier events spanning five minutes. Synthetic reconciliation, empty records and future timestamps are excluded.

- **Session token spike** requires at least 25,000 recent tokens and 15,000 reference tokens. The default trigger is twice the reference rate.
- **Cache hit rate dropped** compares cache reads as a percentage of all prompt tokens, including writes. Both periods need at least 10,000 prompt tokens. The rate must cross below the configured threshold (Claude 98%, Codex 90% by default) and drop by at least five percentage points.

Desktop alerts require fresh usage after startup. At most one is sent per ingestion pass, with token spikes taking priority. Quiet hours, global spacing and per-provider rule cooldowns apply. Project names, model names and session identifiers are omitted from notification text and history.

---

## Analytics tab: ROI and trends

### Cost trend chart

The cost trend line chart aggregates API cost per bucket and shows separate series for Claude and Codex. Available resolutions:

| Resolution | Y-axis value |
|---|---|
| Hourly | Raw cost per hour |
| Daily | Cost per day |
| Weekly | Average cost per day within the week |
| Monthly | Average cost per day within the month |

### ROI factor

The ROI (subscription factor) is:

```
ROI = API-equivalent usage cost / subscription cost over the same interval
```

Each active plan contributes its monthly price divided by the number of days in that month. Partial days are charged only for the fraction of the local day shared by the plan and the usage window. EUR plans use the exchange rate for each day. For example, a 30 USD November plan costs 7 USD from one Monday at noon to the next. With 14 USD of API-equivalent usage, the factor is 2×.

The running ROI chart shows the cumulative factor growing over time: at each date, all API cost accumulated so far is divided by all subscription cost accumulated so far.

### Other analytics sections

| Section | What it shows |
|---|---|
| Usage breakdown | Donut chart with per-provider cost share; centre shows the combined ROI factor for the selected window |
| Activity stats | Session count, active days, average cost per day, and similar aggregate KPIs |
| Hour heatmap | 24-hour grid showing average cost per hour of the day |
| Weekday pattern | Per-weekday bar chart and the top-5 most expensive individual days |
| 5h window peak | Highest single 5-hour window within the selected range |
| Cost efficiency | Per-model cache-hit rates and estimated USD saved through cache reads |
| ROI by tier | Subscription factor broken out by plan tier |
| 5h window history | Rolling utilisation chart over time (requires debug logging enabled) |

---

## 5h window budget

QuotaBar learns from its own usage data how many full 5-hour windows fit into a weekly window. On every poll cycle it compares the percentage increments of both windows:

```
r = Σ ΔWeekly% / Σ Δ5h%        windows per week = 1 / r
```

Pairs are discarded when:
- 5h reset occurred (Δ5h ≤ 0 or `resetsAt` change)
- Weekly reset occurred (ΔWeekly < 0)
- Weekly is saturated (≥ 99.5 %)
- More than 10 minutes between samples (account switch, app pause, log gap)
- ΔWeekly > Δ5h (physically impossible — transient API outliers)

A `resetsAt` change only counts as a real rollover when the difference exceeds 60 seconds (eliminates microsecond API jitter). The ratio is considered reliable after 200 % of accumulated 5h usage — until then the card shows "still learning…".

The ratio is learned per plan tier (`planType`). A moving Codex reset time alone does not count as another used window in history or pressure charts. Usage must also fall, or fall by more than 15 percentage points when the reset time is missing or unchanged. The pressure chart flags observation gaps of at least five hours with no confirmed reset. It counts windows whose peak exceeds 5%.

When an account or plan change is detected, notification comparisons start from the new readings. During a temporary failure the last successful reading stays visible as **Stale**. Its tooltip shows the measurement time when known. A sign-out clears the old reading. Account labels stay anonymous until settings explicitly allow displaying email addresses. Historical usage can cover multiple accounts.

The state is stored in `%USERPROFILE%\.quotabar-win\window-ratio.json` (format version 4; older files are discarded and automatically re-seeded from existing debug logs). On first start the file is built once from available live debug logs. Once the accumulated total exceeds 3000 %, both sums are halved (exponential forgetting) so provider limit changes propagate over time.

**Forecast:** The "limit reached ~…" estimate is based primarily on the weekly usage profile (average tokens per weekday for the last 4 weeks, available after 2 weeks of history), otherwise on the linear weekly average rate. The current burn rate is also shown as "At current pace: …".

---

## Bonus reset detection

QuotaBar detects **unscheduled ("bonus") resets** of the weekly quota window. A bonus reset is when:
- Weekly usage drops by ≥ 10 percentage points **and** falls below 5 %
- But the `resetsAt` timestamp does **not** advance by ~7 days (i.e. it is not a scheduled weekly reset)

This pattern indicates an out-of-cycle reset (e.g. a courtesy reset from Anthropic or incident recovery). The bonus badge on the Live tab shows the estimated extra 5-hour windows available during the bonus period.

Transient API artifacts (e.g. brief utilisation spikes) are filtered by cross-checking against 5-hour window movements. Bonus state persists across app restarts.

---

## Portable usage store and debug logs

QuotaBar optionally writes structured logs to `%USERPROFILE%\.quotabar-win\debug\`:

| File | Content |
|---|---|
| `YYYY-MM-DD.jsonl` | Live events: app start, refresh cycles, snapshots |
| `YYYY-MM-DD.backfill.jsonl` | Legacy daily aggregates retained as a migration input during the compatibility release |

QuotaBar sanitizes and stores usage events under `%USERPROFILE%\.quotabar-win\usage\events\` and quota observations under `%USERPROFILE%\.quotabar-win\quota\`. Legacy backfill records are migration inputs. The System tab shows migration status only. The reader improvements apply to newly processed data. They do not automatically rewrite earlier events or remove old reconciliation entries.

Portable exports include the sanitized usage store, quota snapshots, machine-independent settings, notification state, and a checksum manifest. The privacy boundary explicitly excludes raw provider logs, `auth.json`, `.credentials.json`, machine-specific ingestion state, application logs, caches, and backups.

System Import accepts only portable ZIPs created by **Export data**. An import replaces the portable statistics and settings covered by that archive; it does not merge them with the target account's data. QuotaBar first writes a verified timestamped full backup to `%USERPROFILE%\QuotaBar Backups\`. Importing a portable export between different Windows usernames clears saved provider roots from the source and lets the target discover its own known paths, so a source path such as `C:\Users\Alice` does not remain active for Bob.

The automatic backup is private, full, and intended for same-machine recovery. It has no portable manifest, can contain logs, caches, and target-local paths, and cannot be selected in System Import. Do not share it or use it for a cross-user import. To restore it, fully quit QuotaBar, preserve the current `%USERPROFILE%\.quotabar-win\` separately, extract the trusted backup into a temporary directory, replace the contents of `%USERPROFILE%\.quotabar-win\` while QuotaBar is stopped, and then restart QuotaBar.

---

## Comparison with ccusage

The additional reference cases below use the [Claude](https://github.com/ccusage/ccusage/blob/61271ec6/rust/crates/ccusage/tests/claude_cli.rs) and [Codex](https://github.com/ccusage/ccusage/blob/61271ec6/rust/crates/ccusage/tests/codex_cli.rs) tests at revision `61271ec6`. The QuotaBar tests use synthetic inputs and run without a ccusage installation or personal logs.

| Case | Expected tokens | QuotaBar before | QuotaBar after |
|---|---:|---:|---:|
| Claude compacted advisor copy alone | 0 | 700 | 0 |
| Claude original plus copy, either order | 1,854 | 1,854 | 1,854 |
| Codex subagent, issue 1970 | 1,010 | 1,010 | 1,010 |
| Codex fork, issue 2046 | 20,200 | 20,200 | 20,200 |
| Codex separate compaction with 40 input tokens | 40 | 0 | 40 |

These changes apply when logs are read. Unchanged files are not automatically reimported, and previously stored events are not purged. The comparison covers token accounting on the listed inputs. It does not validate provider invoices.

The reference checks use [ccusage's Claude fixtures](https://github.com/ccusage/ccusage/blob/ec5196c0a7ec35f40584dc910a2d6dcac0ee40b0/rust/crates/ccusage/tests/golden/claude.rs) and [Codex issue 2046](https://github.com/ccusage/ccusage/blob/ec5196c0a7ec35f40584dc910a2d6dcac0ee40b0/rust/crates/ccusage/tests/fixtures/codex/issue_2046.jsonl). The seven-file Claude example yields 58,716 tokens. The marked Codex fork contributes 20,200 tokens. These totals describe those examples only.

For a comparison, match the source files, time zone, interval, model prices and service tier. An archived QuotaBar event may remain after the original log disappears. A rolling interval can also include a different set of requests from a calendar report.

---

## File paths (Windows)

| Purpose | Path |
|---|---|
| Claude JSONL | `%APPDATA%\Claude\projects\**\*.jsonl` |
| Codex JSONL | `%USERPROFILE%\.codex\{sessions,archived_sessions}\**\*.jsonl` |
| Codex config | `%USERPROFILE%\.codex\config` |
| QuotaBar settings | `%USERPROFILE%\.quotabar-win\settings.json` |
| QuotaBar log | `%USERPROFILE%\.quotabar-win\quotabar.log` |
| Debug log | `%USERPROFILE%\.quotabar-win\debug\` |
| Portable usage store | `%USERPROFILE%\.quotabar-win\usage\` |
| Portable quota snapshots | `%USERPROFILE%\.quotabar-win\quota\` |
| Automatic import backups | `%USERPROFILE%\QuotaBar Backups\` |
| Window-ratio state | `%USERPROFILE%\.quotabar-win\window-ratio.json` |

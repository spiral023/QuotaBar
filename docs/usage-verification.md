# Usage verification and duplicate review

## Reproduce the checks

Use the repository's Node 22 runtime. Run `node tools/check-usage-mutations.mjs` from the repository root to test the accounting rules. It starts with an unmodified Vitest run, then changes one expression at a time in memory. It disables the module cache so that a previous transform cannot mask a change. The runner requires the same test count, a matching source anchor and a failing assertion for each change. A missing transform, an unexpected exception or a surviving change fails the check. Review the anchors when the readers change.

The runner establishes a fresh baseline for each group. It covers ingestion and pricing, weekly forecasts and burn rates, alert delivery, calendar reports and changes of primary login. These targeted cases cannot establish a repository-wide mutation score. For example, an earlier run missed a price change exactly at 200,000 tokens. The boundary test now checks the output price at 199,999, 200,000 and 200,001 input tokens including both cache categories.

| Risk | Test strategy | Remaining limit |
|---|---|---|
| Copied requests and compaction | Synthetic provider records, [ccusage comparisons](how-quotabar-calculates.md#comparison-with-ccusage), repeated and reordered inputs | Unknown log formats and missing originals can still obscure ownership. |
| Incorrect prices and counts | Boundary tests, cache partitions, missing-rate combinations and targeted mutations | Provider invoices and changing model prices need separate evidence. |
| Repeated ingestion | Partial logs, active and archived copies, restarts and portable reports | A passing clean import cannot establish that an existing archive is correct. |
| Interrupted writes | Both stores recover version 1 markers after partial renames. A corrupt staged or committed file blocks the batch. | External changes after preflight can still interrupt a rename. The marker remains available for retry. |
| Calendar reports | Compare hourly, daily, weekly and monthly reports, JSON, CSV and analytics on both Vienna clock changes. Check Monday calls against the week containing their tokens. | Hourly output has a separate 168-bucket limit. |
| Primary login and quota | Switch between two logins on the same plan, replay a small drop at reset and vary adjacent weekday profiles across UTC midnight. | A login change requires evidence such as a different account ID or a sign-out. |

## History review

Choose **System → Portable data → Review history** to run an offline comparison in a separate worker. **Cancel review** stops it. The dashboard uses the configured local roots. Large archives can take several minutes. Only aggregate counts, dates and API estimates pass to the dashboard. The result is discarded when the window closes.

After `npm run build`, run `node tools/preview-usage-coverage.cjs` to review the default local roots. The tool accepts no arguments. Progress goes to standard error and aggregate JSON to standard output. To enforce read-only filesystem access with Node 22, run `node --permission --allow-fs-read=* tools/preview-usage-coverage.cjs`.

Both entry points read monthly usage partitions, local logs and saved price snapshots. They skip links, refuse pending store transactions and never open the writable store, fetch prices, recover transactions, extract archives to disk or offer an apply action. A change to history during the source scan marks the result as stale. Files that change during their own read are skipped. A truncated compressed stream contributes no partial import. Run again when idle if coverage is incomplete.

### Reading the results

- Each distinct stored provider ID is matched, changed, ambiguous, a possible copy or missing its local source. Physical repetitions of an ID are reported separately. Synthetic and legacy rows stay outside the comparison. A missing source can simply mean a log expired.
- For a missing source, the review checks whether other activity from that session is still visible. It also compares unmatched rows across IDs by provider, timestamp, model and every token category. A unique pairing and a many-to-one or one-to-many match are shown separately. Both sides retain their original classifications. These clues never merge independent requests.
- A log-only event can be before the first stored event, within the stored period, after its end or from a provider with no stored history. Only the second category is a gap within the observed period. Changing identifiers can produce both an unmatched stored row and a log-only row. Counts are evidence for review, never a deletion or import plan.
- Repeat candidates must have matching counters in storage and a retained earlier request. Linked copies must match the stored original. A bounded replay can also be identified by thread markers. Unresolved forks remain visible. Missing parents, invalid JSON, unfinished tails and unpaired compaction records are reported separately.
- Price comparisons require matching counters and either a log-provided cost or a usable historical price. Applying today's profile to past requests would conflate a settings change with a price change. The comparison therefore preserves the recorded tier when only a current setting is available. Estimates for log-only events can use built-in prices. Amounts are API equivalents and do not change subscription charges.
- Months use UTC. Estimated differences for comparable requests, possible copies and log-only events refer to distinct populations. Do not combine them into a proposed adjustment without checking the underlying records.

### Upgrade behavior

The ZIP manifest declares archive format 2 and usage schema 1 separately. Change the archive format when a required payload changes incompatibly, including portable settings. Change the usage schema when a monthly event can no longer be read safely using the current rules. The application version identifies the writer only. Unknown formats must fail before staging a replacement.

The local source index uses its own version 2. A normal upgrade keeps the existing history boundary and request ownership. A transfer starts with an empty index. When rebuilding it, QuotaBar matches protected Claude log entries to committed event IDs before using their request and message identifiers to recognize later copies. These entries never enter the pricing or write batch. Only local digests survive the scan. If the original is gone and the index has no matching evidence, equal token counts alone cannot prove that two calls are the same. Existing duplicates are never removed automatically.

At first ingestion the app saves a per-provider cutoff in its local ingest index. Previously stored events through that instant stay outside automatic imports and missing-price retries. Older logs discovered later are available for review. A provider with an empty store imports all available records. A new compaction replay cannot move a protected stored record to a newer timestamp. Regular polling continues for new activity.

## Read-only duplicate preview

Run `npm run build` then `node tools/preview-usage-duplicates.cjs`. The command takes no arguments and has no apply mode. It reads the default local Codex sessions and archive plus QuotaBar's monthly usage partitions. It does not open the writable store, acquire a lock, start recovery or save a report. A pending store transaction or a changed partition invalidates the run. The report contains aggregates only. Run while ingestion is idle for a consistent comparison.

- `distinctIds`, `repeatedIds` and `invalidRows` describe physical rows across providers. Repeated IDs are already collapsed by normal store reads. They do not establish excess billed usage.
- `matchedSessionRows` counts stored Codex rows with a corresponding local session. It does not guarantee that the session log is complete. A missing session is never evidence for deletion.
- `repeatedRecords` counts repeated cumulative snapshots with per-turn usage observed in readable logs. `skippedFiles` includes ambiguous filenames and files that changed during a read.
- `candidates` requires a retained earlier request, a later repeated snapshot with the same model and token fields, and matching stored identities, timestamps and usage for both events. A retained request at the repeat timestamp or an ID collision excludes the pair. A repeated amount alone is insufficient.
- `byMonth` groups the possible reduction by UTC month. The token total counts each input category once and excludes reasoning already in output. `knownUSD` sums stored API-equivalent costs. `unpriced` separates missing costs. Neither predicts a refund or a change to the subscription fee.

This deliberately narrow check targets the historical Codex cumulative-counter bug. It cannot certify Claude transcript ownership, unrelated fork replays, logs stored elsewhere or records whose identifiers changed.

## Design for a future approved repair

1. Stop ingestion and acquire the existing data and usage locks in their normal order. Recover pending writes before making a new plan. Take and verify a restorable export. Record its creation date, system, reason, exact location and review point.
2. Rebuild evidence against a fixed revision and source fingerprints. Bind the plan to that revision, the affected months, original and candidate identities, and the expected token and cost deltas. Keep identifiers local. Require explicit approval of the preview and reject stale plans.
3. Use a dedicated store operation restricted to proven Codex replays. Preserve every original, every ambiguous record, other providers and synthetic reconciliation events. Recompute affected ownership state and metadata, supersede the old journal and invalidate daily rollups. Commit affected files through the shared transaction engine under the lock.
4. Reopen and verify per-month counts, costs, session totals and unchanged partitions. Re-ingest the same logs and require zero new candidates from the approved set. Test recovery at each rename boundary before shipping. Restore the verified export if checks fail. Retain the export until cleanup is approved.

The preview implements none of the write steps. Ordinary reconciliation still preserves provider history.

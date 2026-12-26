# Usage verification and duplicate review

## Reproduce the checks

Use the repository's Node 22 runtime. Run `node tools/check-usage-mutations.mjs` from the repository root to test the accounting rules. It starts with an unmodified Vitest run, then changes one expression at a time in memory. It disables the module cache so that a previous transform cannot mask a change. The runner requires the same test count, a matching source anchor and a failing assertion for each change. A missing transform, an unexpected exception or a surviving change fails the check. Review the anchors when the readers change.

The first run detected 11 of 12 selected changes. Changing the higher price threshold from greater than 200,000 to greater than or equal to 200,000 went unnoticed. The new boundary test uses 199,999, 200,000 and 200,001 input tokens, including both cache categories. It checks the resulting output price. All 12 targeted changes then failed assertions across a baseline of 65 tests. This measures a small set of accounting mistakes, not a repository-wide mutation score.

| Risk | Test strategy | Remaining limit |
|---|---|---|
| Copied requests and compaction | Synthetic provider records, [ccusage comparisons](how-quotabar-calculates.md#comparison-with-ccusage), repeated and reordered inputs | Unknown log formats and missing originals can still obscure ownership. |
| Incorrect prices and counts | Boundary tests, cache partitions, missing-rate combinations and targeted mutations | Provider invoices and changing model prices need separate evidence. |
| Repeated ingestion | Partial logs, active and archived copies, restarts and portable reports | A passing clean import cannot establish that an existing archive is correct. |
| Interrupted writes | Both stores recover version 1 markers after partial renames. A corrupt staged or committed file blocks the batch. | External changes after preflight can still interrupt a rename. The marker remains available for retry. |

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

# QuotaBar architecture

QuotaBar is an Electron tray application. The main process owns provider access,
credentials, filesystem writes, windows and notifications. Renderer windows
display data through the sandboxed preload bridge. They cannot access Node or
contact provider endpoints directly.

See the [state machine inventory](state-machines.md) for transition owners,
failure paths and focused tests, and the [glossary](../GLOSSARY.md) for terms.

## Process and module ownership

| Area | Owns |
| --- | --- |
| `main/main.ts` | Startup, tray, refresh lifecycle and shutdown drain |
| `main/detailsWindow.ts` | Dashboard window, view lifecycle and analytics caches |
| `main/reportsIpc.ts`, `main/systemIpc.ts` | Report queries and system/archive actions |
| `main/rendererSecurity.ts`, `shared/ipcContract.ts` | Sender, frame, channel and argument validation |
| `shared/rendererIpc.ts` | Typed bridge requests and responses; runtime validation remains authoritative |
| `main/analyticsWorker.ts`, `main/analyticsActivity.ts` | Background analytics orchestration and shared activity aggregation |
| `main/usageWorkerClient.ts`, `main/usageWorker.ts` | Portable ingestion, reconciliation, revision checks, migration completion, quota writes, recent activity, History and all-time Quick Stats |
| `main/tray.ts`, `main/trayMenuWindow.ts` | Tray actions, hidden popup preparation, measurement, reuse and native fallback |
| `renderer/tabs/analytics-data.js` | Bounded request deduplication, invalidation and timezone-aware cache keys |
| `renderer/tabs/analytics.js` | Selected range, latest-request rendering and analytics UI |
| `renderer/tabs/analytics-window-history.js` | Window-history loading, charts and its independent generation |
| `renderer/tabs/system*.js` | System orchestration, common views, root views and escaped update text |
| `portable/usageStore.ts` | Canonical usage operations and writer locking |
| `portable/usageStoreFormat.ts`, `portable/usageStoreMaintenance.ts` | Store formats, revisions, metadata reads and temporary-file cleanup |
| `portable/migration.ts`, `portable/legacyReconciliation.ts` | Migration ownership/state transitions and legacy reconciliation calculations |
| `portable/archiveService.ts`, `portable/archiveBackup.ts` | Import/export lifecycle and rollback; archive writing and backup verification |
| `portable/dailyRollups.ts` | Disposable daily aggregates, partition reuse and canonical fallback |
| `shared/zonedDate.ts` | Shared timezone conversion with offset caching and exact fallback |
| `main/logging.ts`, `main/asyncLogWriter.ts` | Secret redaction, bounded asynchronous writes, rotation and flush |

## Canonical and derived data

The usage worker keeps a single store across passes. The main thread resolves
source roots, schedules stages and retains the pricing history writer and HTTP
proxy. Price requests carry a model and up to 2,048 timestamps. Full partitions
stay in the worker during ingestion and reconciliation. The worker shares the
existing directory locks with report readers. Shutdown stops the scheduler,
drains outstanding operations and then terminates the worker.

History queries and the all-time summary reuse the import worker's validated
partitions. Only grouped reports return to the main process. It owns the
project alias catalog and resolves each filter before dispatch. The dashboard
loads the selected time window on refresh. Focusing or hovering over Analytics
and Models can start their reads before the tab opens.

The analytics worker retains up to thirteen UTC months of compact quota
observations for weekly history and five-hour pressure. Each read checks
partition identity under the quota lock after transaction recovery. Range
filters are reapplied even on hits. Regular quota reads still return independent
full snapshots, including the fields used for budget calculations.

Monthly usage JSONL files are canonical. Daily rollups are derived and excluded
from portable exports. Their checksummed snapshots include timezone, format,
source identities and durable per-partition generations. Writers invalidate
affected generations before mutating source files, including transaction recovery.
Tracked changes rebuild only affected months when their cached contributions
are independent of global ID deduplication. Ambiguous snapshots rebuild globally
after mutations; managed writers invalidate their global generation when duplicate
IDs are present. Untracked external changes rebuild
from a globally deduplicated canonical read. Corrupt or unavailable cache storage
falls back to canonical data.

UTC partitions can contribute to the same local day. Their provider/model rows
are merged after per-event cost reconciliation. Exact partial ranges still read
canonical boundary events. Imported offset timestamps retain individual rows.

Partition records are owned by the store. Internal readers borrow those records;
public reads and legacy-builder callbacks receive copies, including nested legacy
targets. Reconciliation compares sanitized fields directly, with compile-time
coverage of every scalar field, rather than allocating canonical JSON strings.
Persisted serialization and revisions retain their existing format and ordering.

Cost enrichment receives separate event copies. Its output must preserve event
positions, all non-cost keys and their values. A structural comparison enforces
that boundary without sorting and serializing every field; in-place callback
mutations cannot alter the reference used for validation.

Source-file parse caches retain at most 128 files and 100,000 array items per
provider cache, using least-recently-used eviction. A single oversized array is
not retained, and missing files discard their old entry. These are entry/item
limits, not a byte budget. Portable partition caching still scales with canonical
history; result caches in main and renderer remain separately bounded.

Renderer invalidation clears pending generations as well as cached values.
Only the latest selected-range request may update the visible analytics UI.
Old successes, errors and prefetch results cannot repopulate an invalidated cache.
Models keeps the last usable dataset while a replacement is preparing. The
hourly chart checks its sequence before caching cells and again before drawing.

## Lock order and shutdown

Archive operations acquire locks in this order: application → migration →
ingestion → usage store → quota store. Extraction into modules does not change
that order. Keep coordination in the owning lifecycle module, and keep pure
formatting/reconciliation modules free of locks.

Normal shutdown stops polling and ingestion together. It cancels pending wake
timers, detaches power listeners and aborts live provider requests. Late quota
and pricing results cannot publish. Writes already started finish before
notification persistence, debug recording and application logging drain in order.
The logger redacts
before enqueueing, bounds queued bytes, shares the archive application lock for filesystem writes,
and reports dropped messages under
overload.

The final shutdown drain closes the logger to new entries before waiting for
pending writes. Electron's updater can still log during the final quit event.
Starting a write then can leave an empty application lock directory without
an owner. Ordinary log flushes, including those for an import, remain reusable.

On an installed NSIS relaunch with `--updated`, the primary instance checks
for this empty directory before logging or loading settings. This covers
updates from older builds. Recovery uses non-recursive removal after a grace
period and leaves nonempty directories to normal lock handling. The normal
lock timeout and stale-owner rules still apply to all other starts.

Import restart takes a separate path. Main reserves confirmation before
flushing the log and scheduling relaunch. If scheduling fails, the same staged
archive remains pending. If exit fails after scheduling, a retry only exits.
Transfer controls remain locked throughout recovery.

## Verification

Run `npm run verify`, `npm run test:coverage`, `npm run test:electron` and
`npm run package` with the declared Node/npm versions. The Electron smoke uses
synthetic data and real IPC in a disposable home; it includes reverse-order
analytics responses, in-flight invalidation, literal update text and small cost
axes. See [TESTING.md](../TESTING.md) for installed update acceptance and
[PERFORMANCE.md](../PERFORMANCE.md) for benchmark scope and measurements.

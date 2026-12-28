# QuotaBar Performance-Tracking

Langfristiges Register für Performance-Analysen, Messwerte und offene Optimierungen.

Erstanalyse: 2026-09-05
Last updated: 2026-12-28

## History insights and one-shot reports — 2026-12-28

Windows x64, Node 22.24.0, local files, separate processes with file writes
disabled by Node permissions. A full-range run processed about 454,000 stored
records across 16 monthly files, with Europe/Vienna calendar boundaries.
The table shows single runs. RSS is the peak for each Node process, including
the runtime. It does not measure total desktop memory or idle retention.

| Operation | Original time | Batched time | Original peak RSS | Batched peak RSS |
| --- | ---: | ---: | ---: | ---: |
| Compare saved rates | 6.816 s | 6.678 s | 448 MiB | 203 MiB |
| Daily JSON report | 7.377 s | 7.424 s | 445 MiB | 212 MiB |

Result digests agreed after excluding the report generation timestamp.
The change reduces retained events. These timings do not establish a speedup.

- The CLI reuses the daily accumulator for daily, weekly and monthly reports.
  Price details and these reports retain IDs to detect duplicates and sort
  batches of up to 8,192 records. Keeping the last 4,096 handles small clock
  inversions across batches. A run that sorted the entire history again at the
  first inversion took 19.232 s for prices and 17.794 s for the daily report.
  Late records outside the retained range still trigger a full canonical sort.
  Project, session and hourly reports also retain the selected event range.
- On-demand turn analysis runs in a separate cancellable worker. It builds a
  session index without retaining the event history, reads one transcript at
  a time and throttles progress messages. One restricted run scanned 257
  matching transcripts against the full index in 29.874 s with 111 MiB peak
  RSS. Only a single dated source directory was available to the process.
  Remaining work includes measuring a full multi-root scan and long-idle
  desktop memory after repeated large requests.

## Live quota and idle polling — 2026-12-28

Windows x64, Node 22.24.0, Electron 45.5.0. All measurements used synthetic
data. The idle option is off by default. The following counts are per primary
provider, with successful requests and no cooldown. The fake clock starts
already idle and includes both the initial check and the tick at one hour.

| Selected interval | Fixed checks | Idle checks | Longest idle interval | Maximum extra polling delay |
| --- | ---: | ---: | ---: | ---: |
| 30 s | 121 | 41 | 90 s | 60 s |
| 60 s | 61 | 21 | 180 s | 120 s |
| 120 s | 31 | 11 | 360 s | 240 s |
| 300 s | 13 | 7 | 600 s | 300 s |

The delay describes an unexpected threshold crossing just after a check.
Actual notification delivery also depends on network latency, provider
cooldowns and notification settings. The loop postpones at most two ticks
and never extends an interval past ten minutes. With a two-minute interval,
opening the UI or detecting agent activity at second 359 produced one
immediate check and the next at second 479. Repeat wake events did not
produce duplicate checks. See `tests/refreshLoop.test.ts`.

Five separate Node processes per mode ran `tools/benchmark-polling.cjs`,
alternating the order across pairs. Each measured 200 simulated idle hours
after ten warmups with two in-memory primary providers at 120 s. Fixed polling
made 12,400 calls versus 4,400 with the idle setting. Median process CPU
time for the batch was 672 ms versus 469 ms. Median process peak RSS was
83.32 MiB versus 63.42 MiB. The numbers include the test clock and event
loop. They only describe the scheduler and synthetic quota handling.

The weekly budget worker processed 100,000 usage events plus 40,320 quota
samples for two providers over 28 days. Eleven timed runs after three
warmups took 108.8–150.2 ms, median 120.7 ms. The current weekly series
returned 1,873 measured points and 14 projection points per provider.
The worker uses exact boundaries for resets and the last real measurement.
In 21 paired runs after five warmups, grouping the same 100,000 events took
a median 102.4 ms with date parsing for every row and 46.5 ms with ordered
comparisons for canonical UTC timestamps and normalization of other formats.
All 26 pairs returned identical groups and current-window totals.

Repeated Live benchmarks on the same machine compared commit `bbc12cb` with
the current tree including the earlier ingestion changes. Each started with
100,000 synthetic events, 200 simulated active sessions and ten extra accounts.
The initial alternating runs exposed a race between concurrent dashboard reads.
The final three runs below include the fix and check all ten replies.
Each request received all ten accounts. Ten initial provider requests were
followed by no additional provider calls during the burst. The folded agent
monitor produced no child nodes or additional partition reads.

| Median per run | bbc12cb | Current |
| --- | ---: | ---: |
| Tray CPU, % of one logical core over 16 s | 3.71 | 3.16 |
| Live CPU, same measure | 19.69 | 22.36 |
| Tray working sets, MiB | 647 | 688 |
| Live working sets, MiB | 450 | 471 |
| Folded monitor refresh, median of 21 calls, ms | 23.8 | 21.4 |
| Ten concurrent cached account reads, ms | 4.6 | 6.6 |
| All-time daily history, ms | 1583 | 1149 |
| Four-row anonymized project export, ms | 1117 | 874 |
| Largest main timer gap during export, ms | 21 | 17 |

The sum of working sets includes shared pages and a populated store. These
are point samples. Memory and cached account read time
were higher in these runs. CPU results varied with host load and startup.
The comparison covers both phases and cannot isolate the cost of each feature.

A 12-minute Electron run (`node tools/electron-soak.cjs 12 --live`) made
72 navigation and resize cycles, visited the quota charts ten times and
added eight synthetic events to an initial 100,000. After warmup, from the
271 s sample to 721 s, the collected renderer heap went from 6.88 to
7.51 MiB and the main heap from 44.43 to 43.06 MiB. The renderer kept six
charts and 2,923–2,932 DOM nodes. The run passed both heap growth checks.
This short run does not establish long-term memory behavior.

Open measurements include a full workday with the tray hidden, battery
consumption, provider network latency and notification delivery with real
accounts. Idle polling, public service status and additional accounts remain
independent opt-ins. The measurements do not use an authenticated session.

## Compressed rollouts and history review — 2026-12-27

Windows x64, Node 22.24.0. Four explicit read-only scans of a large profile
with about 443,000 stored provider events, 6,200 source files and 3,182
Zstandard rollouts took 359, 554, 615 and 687 seconds. All 3,182 compressed
files decoded. The third process peaked at 1,832 MiB of working set. Concurrent
test runs and growing logs varied between measurements. These are size and
latency observations for a manual review, not a controlled speed comparison.

- Run the review in a separate cancellable worker. Stream compressed frames
  without temporary extraction, keep a bounded recent rollout cache for
  parent checks and send progress plus aggregate results to the renderer.
- Normal ingestion checks size and timestamps, indexes changed IDs once per
  pass and skips unchanged pre-upgrade archives when both file timestamps
  precede the protected boundary. Linked parents can still be read on demand.
- Live cost windows use stored daily aggregates and exact partial-day events.
  Recompute after the first import and subsequent changes without waiting
  for another quota fetch. Never decompress the entire archive on each poll.
- Remaining work includes measuring peak memory on larger stores and evaluating
  a partitioned comparison if keeping the stored IDs in memory becomes costly.
  The explicit review has no persistent audit cache.

## Dashboard and large local profiles — 2026-12-26

Windows x64, Electron 45.5.0, Node 22.24.0. The opt-in
[profile benchmark](TESTING.md#local-profile-performance) used 440,116
portable events and 77,756 quota samples. The separate System scan used live
file metadata for about 8,530 files totalling 13.1 GiB. Raw conversations
were not read. No provider requests, production writes or installation were
part of this test.

The comparison starts from the build with the tray fix. Each run starts with
fresh derived files, validates the portable store, opens the dashboard, then
requests History and System concurrently. Durations include waiting for other
work. Dashboard timings cover IPC round trips, excluding chart painting.
The gap is the longest observed interval between callbacks of a 10 ms timer
in the main process. CPU time includes worker threads. RSS samples cover the
Electron main process including workers and exclude separate renderers.
Single runs are sensitive to background load, cache state and garbage collection.

### Changes and checks

- History and all-time Quick Stats use the validated partitions in the usage
  worker. Portable reports accumulate per model and bucket directly. A comparison
  against the earlier build matched rows and totals for 240 synthetic queries
  across providers, dates, time zones, projects and breakdown options.
- Live no longer requests every cost window at startup or on quota refresh.
  Models and Analytics start on tab hover, focus or selection. The first
  explicit all-time query now pays for work previously performed speculatively.
- Weekly history and pressure share a compact cache of up to thirteen months.
  A changed month is revalidated under the quota lock. Full budget snapshots
  remain independent. Quota writes now drain on the usage worker.
- The System scan overlaps up to eight metadata calls per root while retaining
  path exclusions and link checks. Across three standalone Node scans the
  median fell from 1,323 to 1,081 ms. Median process CPU time rose from
  2,375 to 2,984 ms. The dashboard comparison below also includes contention
  from loading reports. The reported 10.3 s scan was not reproduced exactly.

### Packaged Electron measurements

| Operation | Tray fix only | With dashboard changes |
| --- | ---: | ---: |
| System scan alone, 8,529 files | 2,133 ms | 1,044 ms |
| System scan during first History request | 6,307 ms | 1,142 ms |
| First History request, 495 rows | 4,691 ms | 2,038 ms |
| Repeated History request | 65 ms | 60 ms |
| History, last 30 days | 56 ms | 48 ms |
| Sessions, last 30 days, 1,092 rows | 1,106 ms | 454 ms |
| Sessions, all 5,025 rows | 3,255 ms | 852 ms |
| Hourly batch, seven days | 441 ms | 237 ms |
| Worker prewarm | 1,431 ms | 840 ms |
| Weekly history after refresh with unchanged files | 1,626 ms | 204 ms |
| Quota write in disposable profile | 169 ms | 136 ms |
| Main timer gap during first History request | 2,689 ms | 21 ms |
| Largest sampled RSS through quota write | 2,133 MiB | 1,340 MiB |

The new build returned 750 Models days in 60 ms and 30 Analytics buckets in
1,541 ms, then 15 ms on repeat. The first weekly history read took 851 ms
and the read after a new quota write took 268 ms. The explicit all-time
summary took 1,442 ms. The previous build had already prefetched it. Its
first weekly history request varied between 3.67 s and 13.53 s across runs
with overlapping background work. These requests lack a comparable cold
baseline. The 30-day Quick Stats call hit a warm cache in the new run.
The Live test returned no active agents and provides no loaded Live timing.

The largest timer gap in the new run was 33 ms during the all-session query.
Daily and session totals agreed for both periods, including costs rounded to
cents. The all-time summary matched the session cost. RSS samples are neither
steady-state memory nor a peak allocation trace. Open checks include extended
idle memory, repeated real provider polling, different WSL storage latency and
first-use Analytics cost. No raw 13 GiB reimport was timed.

The same build passed the separate 600,000-event tray test. One popup
handled 51 simulated clicks with a 14 ms median, 20 ms p95 and 34 ms maximum.
The hidden renderer reported a 117 MiB working set and 45 MiB private bytes.
All 217 checked runtime files and three extra resources matched the unpacked
build. The local installer size and SHA-512 matched its manifest.

## Tray opening during background imports — 2026-12-26

Windows x64, Electron 45.5.0, Node 22.24.0. The isolated tray benchmark
uses 600,000 synthetic events across twelve monthly partitions (287,934,000
bytes). Two passes each ingest one extra event from a local JSONL file and
reconcile the resulting history. No account requests run. Reproduction
instructions are in [TESTING.md](TESTING.md#tray-latency-under-load).

| Longest time from scheduled click to native show | Original | Usage worker only | Worker and reusable popup |
| --- | ---: | ---: | ---: |
| Initial import | 681 ms | 182 ms | 27 ms |
| First reconciliation | 2,879 ms | 235 ms | 30 ms |
| Incremental import | 340 ms | 215 ms | 22 ms |
| Second reconciliation | 3,118 ms | 191 ms | 28 ms |
| Largest gap between 10 ms main-thread timer callbacks | 2,840 ms | 40 ms | 25 ms |

In the original slowest sample, the timer dispatching the click was already
2,791 ms late. The same run's five idle openings took 153–206 ms and created
five windows. The worker keeps event parsing, reconciliation and revision
hashing away from the main event loop. The total reconciliation work still
took several seconds. The scheduler, migration checks, pricing source and
shutdown drain remain in place.

The first menu model now preloads a hidden sandboxed popup. Reopening uses
the current model, checks the latest content height and repositions at the
current tray anchor. Authentication hints can arrive after opening. With
reuse, the initial combined run created one window for 66 clicks. Median
time was 18 ms, p95 was 26 ms and the maximum was 30 ms. The hidden renderer
retained a 140 MiB working set including shared pages. This is a memory cost
of keeping the menu available. Working set is not an incremental RAM estimate.

After skipping redundant renders and handling clicks before the first
authentication hints resolve, the local NSIS build's unpacked ASAR passed
the same check (`node tools/benchmark-tray.cjs 600000 --packaged`). One
window handled 58 clicks with a 16 ms median, 29 ms p95 and 40 ms maximum.
The maximum timer gap was 25 ms. The hidden renderer reported 118 MiB of
working set and 46 MiB of private bytes. All 215 checked runtime files matched
the packaged files byte for byte. The installer digest matched its local
manifest. This test ran the packaged modules in the isolated Electron driver
and did not install the application.

These are individual local runs with different sample counts, including
five idle clicks each. The benchmark schedules a new click 120 ms after the
preceding open/check/hide cycle and includes late timer dispatch. It checks
the DOM separately after show. It excludes physical mouse input, Windows
tray event delivery, display scanout and the user's running installation.
Further measurements should cover prolonged idle periods, native display
changes, live provider polling and concurrent large dashboard queries.

## Live dashboard and project exports — 2026-12-26

Windows x64, Electron 45.5.0, Node 22.24.0. The isolated fixture starts with
100,000 synthetic events across 360 days, 200 recently active sessions, two
primary quota snapshots and ten simulated additional accounts. See
[TESTING.md](TESTING.md) for reproduction. The final review run used
`node tools/benchmark-live.cjs review` with no other QuotaBar build, test
or soak running. CPU and memory depend on startup, GC and scheduling.

| Measurement | Review run |
| --- | ---: |
| Native window hidden, CPU as % of one logical core over 16 s | 2.04 |
| Visible dashboard, same CPU measure over 16 s | 15.96 |
| Sum of Electron working sets, hidden / visible, MiB | 833 / 511 |
| Agent polls during hidden sample | 0 |
| Folded agent list, descendant elements | 0 |
| Median refresh of folded monitor, 21 calls | 15 ms |
| Rows on expansion | 200 |

Chromium still reported a visible document after the native window was hidden.
The controller now sends native visibility changes. Secondary account polling
stops when folded or hidden. An open advisor can still use activity data with a
hidden monitor. A folded monitor computes the summary without building rows.
Before the change the folded list contained 2,206 elements. The review run
used one recent event read across 25 agent requests. It recorded zero
additional main-process partition file reads
during 21 cached monitor refreshes. The counter excludes metadata, file stats,
worker reads and physical disk activity below the file system. Ten initial
simulated provider requests were followed by zero additional requests during
ten concurrent cached account reads. This measures the account client with
injected transports. It excludes primary quota polling and real network latency.
The working sets include shared pages and a recently populated store. These
short samples do not establish lower memory usage.

### History and export

The isolated review run loaded all-time daily history in 530 ms and saved
project JSON in 806 ms. The largest gap between 10 ms main-process timer
callbacks during export was 22 ms. Earlier exploratory runs during ingestion
recorded a gap of 761 ms before moving aggregation to the worker and 26 ms
afterwards. These observations under load are diagnostic only. All three
exports contained four provider/project rows and 120,000,000 tokens.
Stored partial pricing, provider and date filters and anonymized names
are checked separately. Only grouped rows return to the main process. It keeps
the alias catalog, asks about privacy and writes the file. A single-project
filter still uses the main process to resolve the selected alias. Session
exports and large numbers of distinct projects remain separate profiling cases.

After switching the monitor to the shared disclosure control, a second isolated
run (`node tools/benchmark-live.cjs monitor-review`) verified zero folded rows,
zero extra partition reads and 200 rows on expansion. The median refresh took
15.8 ms. History loaded in 541 ms, export took 776 ms and the largest timer gap
was 18 ms.

### Retention under load

The 30-minute Electron run completed 180 cycles in 1,803 seconds across seven
tabs and two window sizes, including repeated monitor expansion. The store
ended with 100,018 events as expected. Checkpoints on Analytics after the first
eight minutes had six charts and 2,816–2,825 DOM nodes. After forced GC, the
renderer heap rose from 6.62 to 7.59 MiB and the main heap stayed between
43.08 and 43.34 MiB. Main RSS varied from 227 to 332 MiB. Both growth checks
passed. This test overlaps the Node soak and local package tests. It measures
retention under load. Idle CPU and day-to-day usage require separate observations.

The real-time Node test completed 3,570 cycles in 7,202 seconds. It inserted 357
events while reading sessions, cycling through source files and writing log
batches. Daily rollups matched a fresh aggregation of all 100,357 events. The
last log batch was present. The 30-minute window peaked at 90 sessions and
the file cache at 128 entries. After three minutes of warmup, heap samples
after cache invalidation and forced GC ranged from 64.53 to 65.36 MiB, with
RSS between 162.98 and 174.19 MiB. The separate final sample after reading and
checking the entire store was 68.77 MiB heap and 190.73 MiB RSS. The two-hour
test exercises the local data pipeline. The Electron window ran for 30 minutes.

## Usage readers and reports — 2026-12-13

The local Windows measurements below use Node 22.23.5 and synthetic inputs.
Run `npm run build` followed by `node --expose-gc tools/benchmark-usage-readers.cjs`.
The script checks totals and operation counts without imposing timing limits.

### Sequential scans

The live readers now keep pending cache hits available until their turn in the
scan. If admitting a miss would evict the next pending entry, the caller still
receives the parsed result without admitting it. File order, fingerprint
checks and both limits (128 entries and 100,000 array items) remain unchanged.
Strict ingestion still bypasses this cache.

Each synthetic Codex file contains 700 events. The test visits the same
ordered set seven times per size and reports the median of the final five
visits. Times cover file stats, opening streams, parsing and collecting events.

| Files | Streams before → after | Median before → after | Repeat after |
|---:|---:|---:|---:|
| 128 | 0 → 0 | 27 → 23 ms | 26 ms |
| 129 | 129 → 1 | 594 → 31 ms | 34 ms |
| 192 | 192 → 64 | 886 → 328 ms | 332 ms |

The separate `node --expose-gc tools/benchmark-cache-churn.cjs` workload
reported 21.29, 21.28, 21.28 and 21.29 MiB of post-GC heap after visiting
128, 256, 384 and 512 files. The oldest entry was evicted. Resident memory
reached 99.37 MiB in that process. Large unchanged collections still require
file stats and rereads beyond capacity. Serving the live cards from a shared
completed import remains open.

### Pricing and coverage

The live readers group timestamps by pricing model. Each lookup still selects
the historical rate for each event. The Codex calculation now obtains missing
models and known costs in one pass. The resolver reuses validated price checksums.
For 10,000 Codex events across five models with one missing price, a synthetic
in-memory lookup received 20,000 calls before and five after. These are local
function calls. The median of five warm runs went from 135 to 13 ms (15 ms on
repeat), with USD 23.16 and the same missing model in both versions.

### Import ownership and partial days

An in-memory Claude ownership experiment used 300 sources of 100 events each
and rechecked one source per trial. Against an initial full-length object
representation, compact 128-bit digest records reduced serialized state
including event IDs from 10,067,303 to 5,087,303 bytes. Across 30 warm trials
the median went from 12.83 to 9.68 ms and p95 from 15.01 to 11.70 ms. Retained
heap above baseline went from 14.62 to 12.48 MiB. This compares two index
designs. The older release without ownership tracking paid neither index cost.

Daily range selection now requests each clipped day once across all model
groups. In 24 synthetic comparisons (10,080 events each, Vienna spring and
autumn transitions, 2/8/16/32 model groups, 7/30/all windows), event counts,
tokens and costs rounded to micro-USD matched raw filtering. For 32 groups,
callback counts fell from 64 to 2 with two clipped days and from 32 to 1
with one clipped day. The test counts callbacks, not physical disk reads.

An hourly check across all 418 time zones returned by this Node runtime
compared 3,661,680 UTC instants in 2026 to Intl. The local date, hour and
offset labels agreed. Separate unit cases cover repeated hours in Vienna,
New York and Lord Howe. Multi-day memory behavior and historical sources
that predate the ownership index need further evaluation.

### Stability checks

A 55-minute run on the initial fork-reader build started with 129 synthetic
Codex files and 258 events. Each minute it appended two events and checked
the live reader, portable store and Vienna daily totals against an independent
count. All checks passed through 368 events. Immediate repeat imports detected
zero changed files. The final post-GC heap sample was 7 MiB. An accelerated
replay of the same 55 updates on the final build also passed. With the other
tests stopped, that build took 21, 26 and 285 ms (medians for 128, 129 and
192 files). The pricing benchmark took 15 ms with five lookups.

An isolated Electron run switched filters 60 times with 10,000 synthetic
events and inspected project and session details. Each check found one active
chart and the selected provider's data. No renderer errors were observed.
A separate smoke run with 100,000 synthetic events covered all seven tabs at
900 × 660 and 750 × 520. These checks do not measure multi-day memory growth.

## Current status — 2026-11-15

Implemented: append ingestion journal, per-root watcher fallback, bounded main
and renderer analytics caches, worker request limits, persisted daily metrics,
per-partition daily rebuilds, shared timezone conversion, shared activity
aggregation and bounded asynchronous application logging. The latest write round
also removes per-record comparison serialization, borrows internally owned
partition records and bounds source-file parse retention.

The older rounds and open-item descriptions below are historical evidence.
In particular, daily rollups are implemented, and unchanged legacy
reconciliation uses the revision memo. See the latest measurements at the end.
See the write and retention measurements below. Canonical event reads and
per-write ID/ownership maps remain necessary in several paths; multi-day memory
behavior and larger source-file populations remain follow-up measurements.

## Warum diese Datei

QuotaBars Kosten skalieren mit der **Anzahl der Events**, nicht mit der Anzahl der
Tage. Bei 1–4 Mrd. Token pro Monat wächst der Store schnell, und Operationen, die
die gesamte Historie anfassen, werden zum Dauerproblem. Diese Datei hält fest, was
gemessen wurde, was daraus folgte und was noch offen ist — damit spätere Arbeit
nicht bei null anfängt.

## Referenz-Datenbestand

Alle Messwerte beziehen sich auf diesen Stand (Entwicklungsmaschine, NVMe-SSD):

| Größe | Wert |
| --- | --- |
| Usage-Events | 184.389 in 12 Monatspartitionen |
| Store-Größe (`~/.quotabar-win/usage/events`) | 125 MB |
| Größte Monatspartition | 41 MB (2026-07) |
| `ingest-state.json` | 14,1 MB, 3.119 Quellen, 172.883 `eventIds` |
| Quota-Snapshots | 36 MB, 43.883 Zeilen |
| Debug-Logs | 86 MB |
| Claude-Quelldateien | 1.870 Dateien, 871 MB |
| Ingest-Zyklen (10 aktive Tage) | 22.028, davon 4.233 mit Schreibvorgang |

## Messmethodik

Reproduzierbar ohne Electron, direkt gegen den echten Store:

```js
// Laufzeit einer Analytics-Abfrage
const { runAnalyticsTask } = require('./dist/main/analyticsWorker.js');
await runAnalyticsTask({ task: 'get', periodStartMs, windowDays, since, until,
  settings: { plans: [], pricingOfflineMode: true, minModelTokenSharePct: 0 },
  cacheHitRate: { claude: 0, codex: 0 }, nowMs, periodEndMs, timeZone });
```

```js
// Schreib-/Leselast: der Store nimmt sein Dateisystem im Konstruktor
const store = new PortableUsageStore(root, { ...nodeFs, writeFile: zaehlend });
```

**Wichtig:** Jede Messung in einem *frischen Prozess* durchführen. Mehrere Läufe
im selben Prozess verfälschen durch JIT-Warmup und gefüllte Caches — ein früher
Vergleich zeigte dadurch fälschlich "keine Verbesserung", wo isoliert −32 % lagen.

**Ergebnisgleichheit** wird über Hashes des Ergebnisobjekts geprüft (`generatedAt`
maskiert). Wichtig: Gegen **feste** Referenz-Hashes zu prüfen funktioniert nicht — der
Store wächst im Betrieb weiter, und schon eine laufende App macht jeden gestern notierten
Hash wertlos. Das hat hier einmal einen Fehlalarm ausgelöst.

Richtig ist ein A/B-Vergleich auf eingefrorenem Datenstand:

```bash
cp -r ~/.quotabar-win/usage/events  <fixture>/     # Datenstand einfrieren
cp ~/.quotabar-win/usage/store-metadata.json <fixture>/
node equiv.js <fixture>            # mit der Änderung
git stash && npm run build
node equiv.js <fixture>            # ohne die Änderung
git stash pop && npm run build
```

Verglichen werden Store-Revision, ein Hash über alle `(id, occurredAt)` in Lesereihenfolge
und ein Report-Hash. Alle drei müssen zwischen den beiden Läufen übereinstimmen.

## Erledigt

### Runde 1 — Rechenlast (2026-09-05)

| Operation | vorher | nachher | Maßnahme |
| --- | --- | --- | --- |
| `getRevision()` warm | 1.250 ms | **9 ms** | Memo über Partitions-Identitäten |
| `portableDataIsReady()` | 2.200 ms | **11 ms** | geteilte Store-Instanz statt neuer pro Aufruf |
| `reports:get` all-time | 3.644 ms | **1.099 ms** | geteilter Store + `dateParts`-Cache |
| `analytics:get` 365 d | 7.147 ms | **5.401 ms** | `dateParts`-Cache |
| `analytics:get` 30 d | 750 ms | **604 ms** | dito |
| `models:get` | 2.124 ms | 1.026 ms | geteilter Store |
| Quell-Listing im Leerlauf | 4×/min (1,6 s) | **1×/min** | `fs.watch` mit Polling-Fallback |

Details:

- **Revisions-Memo** ([usageStore.ts](src/portable/usageStore.ts)) — `storeRevision()`
  serialisierte und hashte bei jedem Aufruf alle Events (~125 MB String). Jetzt
  entscheidet ein Fingerprint aus Partitions-Identitäten; der Digest bleibt
  bit-identisch, daher bleiben persistierte Revisionen in `migration-state.json`
  gültig.
- **`portableDataIsReady()`** erzeugte per Default-Parameter bei *jedem* IPC-Aufruf
  eine neue `PortableUsageStore`-Instanz — also immer ohne Partition-Cache. Ein
  gemeinsames Store-Singleton pro Root (`getSharedUsageStore`) behebt das.
- **Gezielter Cache-Clear** — bei Fremdänderung wird nicht mehr der gesamte
  Partition-Cache verworfen, sondern nur die Monate, deren Signatur sich in
  `store-metadata.json` geändert hat.
- **`dateParts`** ([reportService.ts](src/reports/reportService.ts)) —
  `Intl.formatToParts` lief mehrfach pro Event. Jetzt wird der UTC-Offset pro
  Stunde gecacht.
- **Differenzierte Cache-Invalidierung** — ein Poll-Tick verwarf alle
  Analytics-Caches, obwohl er nur Quota-Prozente bringt. Jetzt fallen nur
  snapshot-abhängige Caches; die Cache-Hit-Rate steckt im Cache-Key statt in der
  Invalidierung.

### Runde 2 — Schreiblast (2026-09-05)

| Kennzahl | vorher | nachher |
| --- | --- | --- |
| Schreiben pro Ingest-Zyklus | 28,7 MB | **14,1 MB** |
| davon Partition | 14,96 MB | **0,4 KB** |
| Lesen pro Ingest-Zyklus | 28,8 MB | **14,1 MB** |
| Hochrechnung pro aktivem Tag | ~12,2 GB | **~6,0 GB** |

- **Partition-Append** — ein neues Event schrieb den kompletten Monat neu. Jetzt
  werden bei reinen Einfügungen nur die neuen Zeilen angehängt. Sicher, weil die
  Dateireihenfolge irrelevant ist (Leser sortieren, der Revisions-Digest wird aus
  der sortierten Menge gebildet). Vorbedingung: Die Datei ist exakt so groß, wie
  dieser Store sie zuletzt geschrieben hat — sonst Vollschreiben, was einen durch
  Absturz abgeschnittenen Append zugleich repariert.
- **Doppelte Verifikation entfernt** — `rollForward()` las und hashte jede Datei
  zweimal (einmal die Staging-Datei, danach nochmals das Ziel nach dem Rename).
  Die Integritätsprüfung vor dem Rename bleibt unangetastet.

### Runde 3 — Ingest-Kadenz und heiße Schleifen (2026-09-06)

Alle vier Änderungen sind ergebnisneutral; nachgewiesen per A/B-Vergleich auf
eingefrorenem Datenstand (200.872 Events), Revision und Report-Hash identisch.

| Operation | vorher | nachher |
| --- | --- | --- |
| `store.read()` (volle Historie) | 950 ms | **519 ms** (−45 %) |
| `reconcile` innerhalb des Ingests | 1.063 ms | **581 ms** (−45 %) |
| `reports:get` all-time | 1.725 ms | 1.480 ms (−14 %) |
| `getRevision()` kalt | 2.754 ms | 2.477 ms (−10 %) |

- **Ruhephase nach jedem Ingest-Durchlauf** (offener Punkt 7). Jeder geplante Durchlauf
  wird von einer Pause gefolgt, die so lang ist wie der Durchlauf selbst, gedeckelt auf
  60 s. Damit rechnet der Hintergrund nur noch etwa die Hälfte der Zeit statt
  durchgehend. Startup- und manuelle Trigger umgehen die Pause. Kosten: Neue Nutzung
  erscheint im ungünstigsten Fall einen Zyklus später.
- **Zeitstempel-Vergleich ohne `Date.parse`.** `compareCanonicalEvents` parste bei *jedem*
  Vergleich beide Zeitstempel — beim Sortieren der ganzen Historie sind das Millionen
  Aufrufe. Da `sanitizePortableEvent` kanonisches UTC erzwingt (`occurredAt !==
  new Date(occurredAt).toISOString()` wird abgelehnt, verifiziert an 200.872 Events),
  sind die Strings gleich lang und lexikografische Ordnung ist chronologische Ordnung.
  Ungleiche Längen fallen auf `Date.parse` zurück.
- **Monatsschlüssel ohne `Date`.** `monthKey(new Date(e.occurredAt))` baute ein
  Date-Objekt und formatierte einen vollen ISO-String, um sieben Zeichen abzuschneiden —
  einmal pro Event in mehreren Schleifen. Aus demselben Grund wie oben ist der Monat
  einfach das Präfix.
- **`canonicalPath` memoisiert.** `path.resolve` lief mehrfach pro bekannter Quelle, also
  tausendfach pro Durchlauf über dieselben Pfade.

### Runde 4 — Ingest-State-Journal (2026-10-17)

Gemessen auf eingefrorenem Datenstand (`ingest-state.json` inzwischen 19,5 MB), gleiche
Kopie für beide Versionen, je ein frischer Prozess. Ein „geänderter Lauf" simuliert genau
eine geänderte Quelle (die jüngste Session-Datei), wie im aktiven Betrieb üblich.

| Kennzahl | vorher | nachher |
| --- | --- | --- |
| Schreiben pro Lauf mit 1 geänderter Quelle | 20.074 KB | **5 KB** |
| Laufzeit mit 1 geänderter Quelle | ~2.220 ms | **~1.750 ms** |
| Laufzeit ohne Änderung | ~1.780 ms | **~1.430 ms** |

- **Append-Journal** ([ingestState.ts](src/portable/ingestState.ts)) — Ein Lauf hängt nur
  die geänderten Quell-Records als eine Zeile an `ingest-state.journal.jsonl` an, statt den
  kompletten Snapshot neu zu schreiben. Kompaktiert wird, sobald das Journal ein Viertel des
  Snapshots erreicht; unter 256 KB Snapshot wird wie bisher immer voll geschrieben.
- **Sicherheitsargument:** Die Journal-Zeile wird *nach* Events und Metadaten geschrieben.
  Fehlt sie oder ein beliebiges Ende des Journals, gelten nur weniger Quellen als verarbeitet;
  der nächste Lauf liest sie erneut und landet bei „existing" — derselbe Pfad wie ein
  Absturz vor dem State-Schreiben. Ein abgerissenes Zeilenende wird übersprungen und erzwingt
  die Kompaktierung.
- **Bindung an den Snapshot:** Der Journal-Header trägt Größe, `mtimeNs` und SHA-256 des
  Snapshots. Ersetzt jemand anderes den Snapshot (Import, ältere App-Version), passt der
  Header nicht mehr und das Journal wird ignoriert — auch bei byte-identischem Inhalt.
  Ältere App-Versionen ignorieren das Journal ohnehin und lesen dann etwas mehr neu ein.
- **State-Cache** ([ingestion.ts](src/portable/ingestion.ts)) — Der geparste State bleibt
  im Prozess, abgesichert über Größe/mtime/ctime von Snapshot und Journal. Vorher wurde er
  bei *jedem* Lauf gelesen, voll validiert und zum Kanonik-Vergleich neu serialisiert, auch
  ohne jede Änderung; dazu ein zweites Komplett-Parsen in der Cost-Enrichment-Vorprüfung.
- **Kein Tiefenklon mehr** — `cloneSources` kopierte alle `eventIds` jeder Quelle pro Lauf.
  Records werden nur ersetzt, nie mutiert; eine flache Kopie reicht, und geänderte Records
  sind damit über die Objektidentität als Delta erkennbar.

### Runde 5 — Watcher pro Root statt alles-oder-nichts (2026-10-17)

Live gemessen in der Dev-Build mit echtem Datenbestand und WSL-Codex-Home (7 Dateien),
App im Leerlauf, `quotabar.log` → `stage=ingestion`:

| | vorher | nachher |
| --- | --- | --- |
| Ingest-Läufe im Leerlauf | alle ~15 s | **alle ~60 s** |
| Main-Thread-Anteil für Ingest im Leerlauf | ~37 % (5,5 s / 15 s) | **~11 %** (6,5 s / 60 s) |

- **[sourceChangeWatcher.ts](src/main/sourceChangeWatcher.ts)** — Ein nicht beobachtbarer
  Root deaktiviert den Watcher nicht mehr für alle. Er wird über den ohnehin vorhandenen
  Zwangsscan abgedeckt (höchstens alle 60 s). Nur wenn *kein* Root beobachtet werden kann,
  wird weiter bei jedem Tick gescannt. Ein Watcher, der zur Laufzeit ausfällt, löst einmal
  einen Scan aus, weil vor dem Fehler Events verloren gegangen sein können.
- **Bewusster Kompromiss:** Änderungen unter einem nicht beobachtbaren Root (WSL) erscheinen
  nach höchstens ~60 s statt ~15 s. Sobald ein lokaler Root eine Änderung meldet, wird ohnehin
  alles gescannt, auch WSL.
- **Testfalle:** Die laufende Claude-Code-Sitzung schreibt selbst in `~/.claude/projects`.
  Wer den Leerlauf misst, darf in der Zeit nicht mit Claude Code arbeiten, sonst ist jeder
  Tick zu Recht „geändert“.

### Runde 6 — Endlos-Retry unbepreister Events (2026-10-17)

Gefunden per CPU-Profil des laufenden Main-Prozesses (`electron --inspect`, CDP-Profiler)
und Abgleich Platte ↔ State: **133 von 2.367 Quellen** galten in jedem Lauf als geändert,
wurden komplett gelesen und nie in den State übernommen. Dazu las jeder Lauf den gesamten
Store (264k Events, 1,9 s), um ihn neu zu bepreisen.

Ursache: Eine Quelle mit auch nur einem unbepreisten Event bleibt bewusst aus dem State, und
`costEnrichmentVersion` bleibt leer, damit später ein Preis nachgetragen werden kann. Der
Nachtrag wurde aber **bei jedem Tick** versucht. Auslöser waren fast nur `<synthetic>`-Einträge
von Claude Code (API-Fehler wie „session limit“, „No response requested.“) mit 0 Tokens, für
die es nie einen Preis gibt; 132 Session-Dateien enthielten mindestens einen davon.

| Leerlauf-Lauf ohne Änderung (live) | vorher | nachher |
| --- | --- | --- |
| `stage=ingestion` | 5,5–8,5 s | **1,5–2,4 s** |
| Quellen, die jeder Lauf neu liest | 133 | **3** (aktive Session + 2 mit echt unbepreisten Modellen) |
| Store-Vollread zur Kostenreparatur | jeder Lauf | **≤ 1×/h** und beim Start |

- **0 Tokens → 0 $** ([costEnrichment.ts](src/portable/costEnrichment.ts)) — Events ohne
  Tokens gelten ohne Preis-Lookup als vollständig bepreist (`pricingVersion: "zero-tokens"`).
  Ohne Versionserhöhung: Wo die Reparatur noch aussteht, holt der nächste Lauf das nach.
- **Retries gedrosselt** ([ingestion.ts](src/portable/ingestion.ts)) — Eine Quelle, die nur
  am fehlenden Preis hängt, wird bei unverändertem Fingerprint höchstens stündlich neu gelesen,
  die Store-Reparatur ebenso. Gilt nur, solange die State-Dateien so sind, wie dieser Prozess
  sie hinterlassen hat; Fremdschreiben (Import, anderer Prozess) setzt die Drossel zurück.
  Rein im Speicher, kein Formatwechsel.
- **Datenprüfung** gegen ein Backup vor dem Lauf: Events, Tokens und Kosten bis 10:00 und
  11:00 UTC identisch; einzige Änderung sind 150 `<synthetic>`-Events mit jetzt 0 $.
- **Danach noch unbepreist** (684 Events): `gpt-5-codex-mini` (675), `codex-auto-review` (6)
  und eine Antigravity-Proxy-Route mit `ag-`-Präfix (3). Erledigt im Folge-Commit: Alias
  `gpt-5-codex-mini` → `gpt-5.1-codex-mini`, die beiden anderen bewusst mit 0 $
  (`pricingVersion: "unpriced-model"`), sofern der Lookup keinen Preis findet.
- **Profil-Fallstrick:** In async-Code zeigt die inklusive Zeit eines Aufrufers nur den
  synchronen Teil bis zum ersten `await`. `readSource` erschien mit 0,3 s, obwohl die
  JSONL-Reads darunter Sekunden kosteten. Lese-Hotspots über die Self-Time der Blätter
  (`processJsonlFile`, Readline, `string_decoder`) zuordnen, nicht über Aufrufer.

### Runde 7 — Startpfad und Revisions-Hashes (2026-10-17)

Live gemessen in der Dev-Build mit echtem Datenbestand, je zwei Starts hintereinander (der erste
füllt das Legacy-Quota-Manifest und schließt die Kostenreparatur ab, der zweite ist der
Normalfall).

| Start | vorher | nachher (2. Start) |
| --- | --- | --- |
| Session-Start → erste Live-Quota-Abfrage | ~22 s | **~1,6 s** |
| `quota_migration` | 2,9–5,4 s (63k Snapshots) | **0,5 s** (146 Snapshots, nur heutiges Log) |
| `migration_completion` | ~1,0 s | **0,03–0,09 s** |
| erster Ingest-Lauf | 8,4 s | **3,4 s** (keine Kostenreparatur mehr) |
| `legacy_reconciliation` | 4,1–5,0 s | 5,3–6,0 s (kalter Cache, jetzt parallel zu Polling/UI) |

| Refresh-Lauf mit neuen Events | vorher | nachher |
| --- | --- | --- |
| `legacy_reconciliation` | 2,6–3,5 s | **2,3 s** |
| `migration_completion` | 0,85–1,3 s | **0,03 s** |
| `consumer_prewarm` | 1,3–1,8 s | 0,7 s |
| Folge-Stages gesamt | ~5–6 s | **~3,1 s** |

`legacy_reconciliation` beim Start bleibt offen: Dort muss die Revision einmal kalt berechnet
werden, und Polling/UI laufen jetzt parallel. Der nächste Hebel ist Option 2 aus Punkt 3
(überspringen, wenn kein Legacy-Tag betroffen ist).

- **Live-Pfad entkoppelt** ([main.ts](src/main/main.ts)) — `startPortableData()` startet erst
  nach `refreshLoop.start()` und läuft im Hintergrund. Der Shutdown setzt ein Stop-Flag und wartet
  auf die laufende Vorbereitung, damit kein Commit abgeschnitten wird und danach kein
  Ingest-Lifecycle mehr anläuft. Das Detailfenster überbrückt den Zwischenzustand mit
  `portableDataPreparing` und Retry.
- **Verworfener Hash gestrichen** ([usageStore.ts](src/portable/usageStore.ts)) — Der
  Builder-Parameter `revision` von `reconcileLegacyDerived` entfällt; ohne Writes und in
  `commitIfRevision` dient die memoisierte, byte-identische `currentRevision()`. Ein Test prüft
  die Gleichheit mit einer frischen Vollberechnung.
- **Legacy-Quota-Import inkrementell** ([debugBackfill.ts](src/main/debugBackfill.ts)) —
  Manifest `cache/legacy-quota-import.json` (Größe + mtime je Debug-Log, maschinenlokal, bewusst
  nicht im archivierten `quota/`). Ignoriert, wenn keine Quota-Partitionen existieren; erst nach
  erfolgreichem Append geschrieben; nach angewendetem Archiv-Import gelöscht.
- **Preise:** `gpt-5-codex-mini` per Alias auf `gpt-5.1-codex-mini` (+3,23 $ Codex-Kosten),
  `codex-auto-review` und `ag-`-Proxy-Routen bewusst 0 $, sofern kein Preis gefunden wird.
- **Datenprüfung** gegen Backup: Events und Tokens identisch, Quota-Snapshots bis 11:45 UTC
  identisch (63.296), 0 unbepreiste Events.

## Feldbefunde aus v2.1.0

Nach dem Rollout auf der Entwicklungsmaschine (184k Events) aufgetreten.

### Livelock beim Start (behoben in 2.1.1)

`createPortableIngestionRunner.waitForGeneration()` wartete über die drain-Promise auf
*alle* angeforderten Durchläufe statt auf den eigenen. Sobald ein Ingest-Zyklus länger
dauert als das 15-s-Intervall, werden neue Generationen schneller angefordert, als sie
fertig werden — die Promise löst nie auf. Damit blieb `await lifecycle.start()` in
`main.ts` hängen und alles danach wurde nie erreicht, insbesondere `tray.rebuildMenu()`
und `refreshLoop.start()`. Symptom: Die App lädt, aber der Refresh-Balken hängt und es
kommen keine Quota-Daten mehr.

Der Bug war latent vorhanden und schlug zu, als die Zykluszeit über das Intervall stieg.
Nachweis in den Logs: `refresh.start` und `snapshot` fehlen nach dem Start vollständig.

### Watcher auf WSL-Pfaden wirkungslos (behoben in Runde 5)

`fs.watch(..., { recursive: true })` scheitert auf UNC-Pfaden mit `EISDIR` (beobachtet für
ein Codex-Home unter `\\wsl.localhost\...`). Damals schaltete schon *ein* solcher Root den
ganzen Watcher ab, und es wurde bei jedem Tick gescannt. Die ursprüngliche Einschätzung,
ein Teil-Watch bringe nichts, weil der Scan ohnehin alle Roots listet, übersah den
eigentlichen Gewinn: Gespart wird nicht im Scan, sondern durch ausfallende Ticks. Siehe
Runde 5.

### Ingest-Hotspot: Type-Guard validierte Event-IDs millionenfach (behoben in 2.1.2)

Ein CPU-Profil des Ingest-Laufs zeigte **37,5 % der Zeit in `RegExp: ^[a-f0-9]{64}$`** —
der Event-ID-Prüfung in `isEventIds()`. Ursache: `isCurrentIngestSourceState()` validiert
jede eventId einer Quelle neu, und der Guard wird in Schleifen über *alle* bekannten
Quellen aufgerufen (`findPreviousSource`, `removeLegacySource`, die Owner-Sammlung). Bei
3.389 Quellen mit zusammen 188.069 IDs ergibt das hunderte Millionen Regex-Tests.

Fix: Validierte Records werden pro Objekt in einem `WeakSet` gemerkt. Sicher, weil
Source-Records immer als Ganzes ersetzt und nie in place mutiert werden.

Wirkung auf einen kompletten Ingest-Lauf (3.389 Quellen, 122 geändert):

| | vorher | nachher |
| --- | --- | --- |
| Gesamt | 17.723 ms | **10.346 ms** (−42 %) |
| davon nicht in Listing/Lesen/Reconcile | 12.516 ms | 5.095 ms |

Danach ist kein dominanter Posten mehr übrig: Datei-Stats ~8 %, JSONL-Parsen ~5 %,
Store-Operationen (`readValidEvents`, `compareCanonicalEvents`, `monthKey`) ~13 %.

**Lehre:** Die ursprüngliche Vermutung war die verschachtelte Kollisionsschleife in
`ingestion.ts` (122 × 3.289 Owner). Nachgemessen kostet die nur 449 ms — ein invertierter
Index würde daraus 55 ms machen, also 0,4 s statt der vermuteten Sekunden. Ohne Profil
wäre hier viel Aufwand am eigentlichen Problem vorbeigegangen.

### Ingest-Zyklus länger als sein Intervall

Gemessen auf derselben Maschine am selben Tag, Mediane in ms:

| Stage | v2.0.0 | v2.1.0 |
| --- | --- | --- |
| ingestion | 15.629 | 16.756 |
| legacy_reconciliation | 3.129 | 3.141 |
| migration_completion | 1.283 | 1.304 |
| consumer_prewarm | 2.441 | **1.557** |

Ein voller Zyklus dauert ~22 s bei 15 s Intervall, die App rechnet also praktisch
ununterbrochen und blockiert dabei den Main-Thread. Runde 1 und 2 haben die
Dashboard-Pfade optimiert (`consumer_prewarm` −36 %), den Ingest-Stage aber nicht
angefasst — der ist jetzt der dominante Posten. Siehe offene Punkte 1, 3 und 7.

## Offen

Priorisiert nach Nutzen/Aufwand. Zahlen aus den Messungen oben.

### 1. ~~`ingest-state.json` aufteilen~~ — erledigt in Runde 4

Gelöst über ein Append-Journal statt Sidecars/Chunks, siehe Runde 4.

### 10. ~~Ingest live ~4 s langsamer als isoliert~~ — Hauptursache behoben in Runde 6

Ursache war der Endlos-Retry unbepreister Events. Live jetzt 1,5–2,4 s gegenüber ~1,4 s
isoliert; der Rest ist im erwartbaren Rahmen für einen Prozess mit paralleler Last.
Ursprünglicher Befund:

Isoliert (frischer Prozess, ruhige Datenkopie) dauert ein Lauf ohne Änderung ~1,4 s; Listing
und `stat` aller 2.367 Quellen machen davon ~1,4 s aus (Claude 2.182 Dateien: ~0,7 s Listing,
~0,35 s stat; WSL: ~50 ms). In der laufenden App meldet `stage=ingestion` bei `count=0`
aber 5,5–8,5 s, unverändert seit mindestens 07.10. WSL und das Lock-Polling (25 ms) sind
ausgeschlossen. Vermutung: Konkurrenz auf dem Main-Thread bzw. im libuv-Threadpool mit
Quota-Polling, Analytics-Worker-Kommunikation und Fenster. Nächster Schritt: CPU-Profil des
Main-Prozesses (`--inspect`) während eines Leerlauf-Ticks.

### 9. Partition-Vollschreiben beim ersten Lauf nach Prozessstart — mittel

Neu gefunden bei der Messung zu Runde 4: Der erste Ingest-Lauf eines Prozesses schrieb
129–149 MB, obwohl nur 8–10 Events neu waren. Ursache: `appendableFiles` ist beim Start
leer, also darf der Store an keine Partition anhängen und schreibt jeden betroffenen Monat
komplett neu. Passiert bei jedem App-Start. Möglicher Ansatz: die Append-Vorbedingung beim
ersten Lesen einer Partition aus deren tatsächlicher Größe ableiten, sofern die Datei
vollständig und mit Zeilenende gelesen wurde.

Geprüft 2026-10-17: Der Ansatz ist sicher (Größenprüfung und Append liegen im selben Root-Lock),
aber nur mit strengerer Vorbedingung. Zeilenende allein reicht nicht: Jede nicht-leere Zeile
muss gültig sein, im richtigen Monat liegen und eine eindeutige ID haben, sonst verewigt ein
Append Defekte, die ein Rewrite repariert hätte (`archiveContentValidator` lehnt sie ab; Test
`portableUsageStoreAppend.test.ts:117` deckt genau das ab). Zweite Einschränkung: Ein einziges
Update irgendwo setzt `mutatedStored` global und erzwingt Rewrites **aller** betroffenen Monate
([usageStore.ts:454](src/portable/usageStore.ts#L454)). Ob der Start-Lauf überwiegend durch
Updates oder durch Inserts umschreibt, ist noch nicht gemessen — vor der Umsetzung klären,
sonst greift der Fix nicht.

### 11. ~~Live-Polling startet erst nach ~22 s Startarbeit~~ — erledigt in Runde 7

Ursprünglicher Befund: `refreshLoop.start()`, `NotificationService` und Updater liefen erst nach
`await preparePortableData` und `await portableIngestionLifecycle.start()`
([main.ts:196, 260, 333](src/main/main.ts#L333)). Tray und Klick-Menü sind sofort da, zeigen
aber bis zu ~22 s gecachte Quota-Werte. Start-Stages live: ingestion 8,4 s,
legacy_reconciliation 5,0 s, quota_migration 2,9–5,4 s, migration_completion 1,0 s,
consumer_prewarm 1,8 s, danach sofort ein zweiter Refresh-Pass (~1,5 s). Jeder Start fährt
bewusst alle Stages (Test `portableStartup.test.ts:156`), es gibt keinen Skip-Marker.
Entkoppeln ist der größte spürbare Hebel; Risiko mittel wegen der Livelock-Historie (siehe
Feldbefunde).

### 12. ~~quota_migration liest bei jedem Start 73 MB Debug-Logs~~ — erledigt in Runde 7

Ursprünglicher Befund: `readLegacyQuotaSnapshots` parst alle 106 `debug/YYYY-MM-DD.jsonl` (~63k Snapshots),
`appendQuotaSnapshots` liest zum Deduplizieren alle betroffenen Quota-Partitionen (~52 MB) und
schreibt im Normalfall nichts. Nicht einfach abschaltbar: Er heilt fehlgeschlagene
Live-Appends (20× `Portable quota snapshot save failed` im Log, zuletzt 17.10.). Ansatz: ein
Manifest mit Größe/mtime je Debug-Datei, nur geänderte Dateien lesen (normal heute/gestern).

### 13. ~~Kostenreparatur-Drossel greift beim Start nie~~ — erledigt in Runde 7

Mit Preisen für alle Modelle ist die Reparatur abgeschlossen (`costEnrichmentVersion: 1`), der
erste Lauf liest den Store nicht mehr. Kommt ein neues unbepreistes Modell hinzu, greift
wieder die stündliche Drossel; beim Start läuft dann einmal ein voller Versuch.

### 2. Persisted daily rollups — implemented; incremental partitions added 2026-11-15

Der Architektur-Fix: `rollups/<YYYY-MM>.jsonl` je Tag × Provider × Modell mit
Tokens und Kosten. Analytics, History und Models lesen dann ~300 Zeilen statt
184.389 Events; nur der laufende Tag wird neu berechnet. Damit skaliert die App
mit *Tagen* statt mit *Events* — die Voraussetzung dafür, dass sie langfristig
schnell bleibt. Adressiert zugleich `models:get` (1,0 s) und `windowHistory`
(0,85 s), die weiterhin die volle Historie lesen.

### 3. Historical reconciliation profile — unchanged runs now use the revision memo

Die Debug-Logs sind **nicht** der Kostenpunkt. Gelesen werden nur die 201 `*.backfill.jsonl`
(36 MB, 320 ms, und im Refresh-Pfad sogar außerhalb des Stage-Timers); sie sind seit
14.07.2026 eingefroren, `runBackfill` hat keinen Aufrufer mehr.

Die ~2,9 s von `legacy_reconciliation` (count=0) und ~1 s von `migration_completion` sind fast
nur `storeRevision`: JSON-Serialisierung aller 264k Events plus SHA-256, ~1,2 s pro Aufruf
(read-only nachgemessen). `reconcileLegacyDerived` rechnet ihn zweimal
([usageStore.ts:300](src/portable/usageStore.ts#L300) und `:377`), den ersten verwirft der
einzige Aufrufer ungenutzt (`void revision`, [migration.ts:224](src/portable/migration.ts#L224));
`commitIfRevision` rechnet ihn ein drittes Mal. Dazu zwei volle Klone und mehrere Sorts.

Optionen nach Nutzen/Risiko:
1. Den verworfenen Hash streichen und `revisionMemo` nach eigenen Writes setzen, damit
   `commitIfRevision` die memoisierte Revision nutzt. Spart ~2 s pro Lauf, ändert keine Daten.
2. Reconciliation überspringen, wenn kein geänderter Event-Tag ein Legacy-Tag ist
   (2025-09-24 bis 2026-07-14) und die Backfill-Dateien unverändert sind. Die Tag-Erkennung
   muss eine Obermenge sein (inkl. `activityChanged`/Kosten-Reparatur), sonst driften die
   synthetischen Rest-Events.
3. `consumer_prewarm` (~1,5–1,7 s) nicht abwarten: Er läuft im Worker, verlängert aber Zyklus
   und Cooldown.

### 4. Ein Analytics-Durchlauf statt mehrerer — mittel

`analytics:get` läuft rund 15 volle Durchgänge über alle Events (zwei Reports,
dazu `sessionStats`, `hourHeatmap`, `weekdayDistribution` je dreifach für
claude/codex/all). Die Provider-Aufteilung ließe sich in einem Durchgang
erledigen. Größter verbleibender Posten in den 5,4 s der 365-Tage-Abfrage.

### 5. Retention für Quota-Snapshots und Debug-Logs — niedrig

36 MB bzw. 86 MB, wachsen unbegrenzt, obwohl nur Aggregate genutzt werden. Es ist
Append-Last, nicht Rewrite-Last — für die SSD irrelevant, aber es verlangsamt
`windowHistory` (parst 36 MB für 22 Ergebniszeilen, ohne Cache).

### 6. Speicherverbrauch — beobachten

RSS ~650 MB nach einem vollen Read; Main-Prozess und Analytics-Worker halten je
einen eigenen Partition-Cache. Bisher kein Problem, sollte aber mit dem Store
mitwachsend im Auge behalten werden. Erledigt sich weitgehend mit Punkt 2.

### 7. Datei-Stats im Ingest — mittel

Nach Runde 3 der größte verbliebene Einzelposten im Profil: `internalModuleStat` mit ~8 %,
also 3.389 `lstat`-Aufrufe pro Durchlauf für die Änderungserkennung. Die sind grundsätzlich
nötig — offen ist, ob sich die Menge eingrenzen lässt, etwa indem Quellen mit weit
zurückliegendem `processedAt` seltener geprüft werden. Vorsicht: Das ist genau der
Mechanismus, der Änderungen erkennt; eine falsche Eingrenzung verliert Nutzungsdaten.

### 8. Klonen bei jedem Store-Read — mittel

`readValidEvents` gibt `cached.events.map(clonePortableEvent)` zurück, kopiert also bei
jedem Lesevorgang die gesamte Historie. Das treibt die GC-Last (~4,6 % im Profil).
`Object.freeze` statt Klonen wäre schneller, verlagert aber eine bisher stille Annahme
(„Aufrufer mutieren nicht") in eine harte Zusage — im strict mode würde eine Mutation
werfen. Erst prüfen, ob wirklich kein Aufrufer mutiert.

## SSD-Verschleiß

Nach den Messungen **unkritisch**, entgegen der ursprünglichen Sorge:

- ~6,0 GB pro aktivem Tag (nach Runde 2), bei 200 aktiven Tagen ~1,2 TB/Jahr
- Typisches TBW-Budget einer 1-TB-TLC-SSD: 600 TBW → rechnerisch mehrere
  Jahrhunderte

Die Schreiblast war nie ein Haltbarkeitsproblem, sondern ein Effizienzproblem:
29 MB für ein einziges neues Event. Sie wächst mit der Historie, weshalb Punkt 1
und 2 trotzdem lohnen.

## Erkenntnisse und Fallstricke

- **Datei-Identitäten sind nicht kollisionsfrei.** Ein Test mit 400 schnellen
  Schreibvorgängen gleicher Größe ergab **8,8 % Kollisionen** bei
  `size:mtimeNs:ctimeNs`; die beobachtete mtime-Auflösung lag bei ~0,4 ms. Caches
  dürfen sich deshalb nicht allein auf Identitäten verlassen — die Invalidierung
  gehört an die Stelle, an der alle Schreibpfade zusammenlaufen (`rollForward`).
- **Verzeichnis-mtime taugt nicht zur Änderungserkennung.** Änderungen an Dateien
  in Unterordnern ändern die mtime des Root-Verzeichnisses nicht (getestet auf
  NTFS). Nur `fs.watch(recursive)` funktioniert — mit Fallback, da UNC-/WSL-Pfade
  scheitern können.
- **Performance-Tests müssen mutationsgeprüft sein.** Zwei Testsuiten blieben hier
  grün, obwohl die optimierte Logik deaktiviert war: beim `dateParts`-Test, weil
  kein realer Zeitzonenfall den Fallback auslöst; beim Append-Test, weil ein
  Rewrite chronologisch sortierter Events zufällig dasselbe Dateiergebnis liefert.
  Vor dem Vertrauen auf einen solchen Test: Optimierung deaktivieren und prüfen,
  ob er rot wird.
- **Der DST-Fallback in `dateParts` ist bewusst ungetestet.** Ein Durchlauf über
  alle IANA-Zonen für 2024–2027 fand keine Umstellung, bei der eine UTC-Stunde mit
  Offsetwechsel den lokalen *Tag* verschiebt. Der Code bleibt als Absicherung gegen
  künftige tzdata-Änderungen und pre-1900-LMT-Offsets, ist im Quelltext aber als
  nicht testabgedeckt markiert.

## Audit measurements — 2026-11-14

This audit did not change application code or implement an optimization. The
existing measurements above remain historical observations, not measurements
of the current release. In particular, the ingestion journal, watcher fallback,
unpriced-event retry throttle and startup decoupling are already implemented.

### Synthetic analytics baseline

Measured the current compiled `runAnalyticsTask({ task: "get", ... })` with a
365-day range, `Europe/Vienna`, no subscription plans, offline pricing, and an
empty injected quota-snapshot reader. Each dataset ran once in a fresh Node
process. All events were synthetic, split equally between Claude and Codex,
with stored token costs; no provider credentials or production store were read.

| Synthetic events | Analytics task duration | Process RSS after task |
| --- | --- | --- |
| 10,000 | 195 ms | 121 MiB |
| 100,000 | 1,477 ms | 308 MiB |

Environment: Windows, Node v26.13.1, installed TypeScript 5.9.3, QuotaBar 2.3.1
source. The repository declares Node 22.23.4; these numbers are therefore a
development-host baseline, not a validated Node 22 or Electron benchmark. Timing
excludes module loading, event generation, disk reads and renderer painting.
RSS includes the synthetic input array and module state. A single sample does
not establish a latency distribution or isolate a bottleneck.

### Follow-up priorities

- Add a repeatable synthetic benchmark with multiple fresh-process samples,
  fixed input, result-equivalence checks and stage timings before optimizing.
- Consolidate repeated event filtering, adaptation and provider aggregation in
  `analyticsWorker.ts`; then evaluate persisted daily rollups for additive
  metrics. Session duration, overlapping active time and timezone boundaries
  need richer intermediate data or an event-based fallback.
- Re-measure first-ingest partition rewrites and legacy reconciliation before
  applying the still-open changes described above.
- Measure cache retention and main-thread stalls. Partition reads still clone
  events, analytics result caches have no size limit, and application logging
  performs synchronous filesystem operations.

### Implemented maintenance and validated baseline — 2026-11-14

- Analytics result caches now retain at most 32 entries, evicting the least
  recently used key. A rejected request from an older cache generation cannot
  remove its replacement. Regression tests cover both behaviors.
- Model pricing groups events by normalized model once instead of filtering the
  entire history for every model. Existing stored-cost and missing-component
  tests verify the resulting pricing behavior.
- Worker requests have a 60-second deadline and a limit of 16 outstanding
  requests. A timed-out worker is terminated and can be recreated on demand.
- Daily rollups were implemented in the follow-up below. Consolidation of full
  activity/session analytics, partition cloning and asynchronous logging remain
  follow-up work.

Run `npm run build` followed by `node tools/benchmark-analytics.cjs` using the
Node version in `.nvmrc`. The benchmark injects synthetic input and an empty
quota reader, uses three fresh processes for each size, checks identical result
hashes within each size, and cleans its disposable home. No production store or
provider credentials are used.

| Events | Three task samples | Median | Process RSS range |
| --- | --- | --- | --- |
| 10,000 | 336 / 344 / 335 ms | 336 ms | 95 MiB |
| 100,000 | 2,280 / 2,375 / 2,269 ms | 2,280 ms | 238–242 MiB |

Environment: Windows, Node 22.23.4, TypeScript 5.9.3, updated dependencies and
the maintenance source. No other QuotaBar test/build ran concurrently with this
recorded benchmark. These results are not directly comparable with the earlier
Node 26 single samples. Timing still excludes input construction, filesystem
reads and renderer painting; RSS includes input and module state.


### Persisted daily rollups — 2026-11-14

Daily/weekly/monthly portable reports and Models now consume persisted additive
provider/model/day rows. The snapshot is scoped by timezone and format version,
checksummed, atomically replaced and guarded by the existing portable root lock.
Source identities include size, nanosecond timestamps, device and inode. A durable
write generation invalidates all timezone snapshots before append, replacement,
removal and transaction recovery, covering same-stat writes. Metadata-only
checkpoints preserve it. Corruption or unavailable cache storage falls back to
canonical events. Portable exports exclude the derived files.

Cost reconciliation runs per source event before summing; Models keeps the raw
component totals and separate missing-pricing evidence. Exact instant ranges
fall back to canonical reads for partially included boundary groups. Activity,
hourly, project and session analytics continue to use events because their
non-additive semantics require them.

The append invalidation test freezes every partition stat and asserts that the
actual append path ran. A mutation check disabling append invalidation produced
the expected stale one-event total instead of two and failed that test. Restoring
the invalidation passes. Additional regressions cover transaction recovery,
replacement/removal, external import, DST/month boundaries, corrupt files,
pricing completeness and archive exclusion.

The first read after any source mutation still rebuilds a full daily snapshot.
Incremental per-partition rollups, full activity/session aggregation, source
cloning and asynchronous logging remain separate measured follow-ups.


#### Measured daily report comparison

`node tools/benchmark-rollups.cjs`, Windows, Node 22.23.4, native TypeScript
7.0.2 build, Europe/Vienna, 100,000 synthetic events across 12 partitions.
Each sample ran in a fresh process. No QuotaBar build, test or Sandbox VM ran
concurrently. Input generation/module loading and renderer painting are excluded;
timed work includes the portable lock, source/cache reads and report generation.
Filesystem pages may already be cached by Windows; "cold" means no daily snapshot,
not a cold physical disk. RSS is measured after the task.

| Path | Samples | Median | JSONL reads per sample | RSS |
| --- | --- | --- | --- | --- |
| Canonical events | 1,015 / 1,063 / 1,032 ms | 1,032 ms | 12 | 188–206 MiB |
| First snapshot build | 1,489 ms | one sample | 12 | 170 MiB |
| Persisted snapshot, fresh process | 72 / 74 / 74 ms | 74 ms | 0 | 58 MiB |

The cached daily report was about 14 times faster in this fixture. The first
snapshot build was slower than a raw report and still scales with full history.
All seven reports had identical row/total hashes after rounding numerical values
to six decimal places. The warm-path assertion also requires zero JSONL reads.
These measurements describe additive daily reports, not the full activity/session
Analytics screen or end-to-end UI latency.


## Renderer and performance maintenance — 2026-11-15

Implemented latest-request rendering and invalidation-safe prefetch, a 32-entry
renderer LRU, strictly checked IPC/data-loading helpers, literal update text,
adaptive cost ticks, shared timezone conversion/activity aggregation and bounded
asynchronous application logging. The five source files previously over 1,000
lines were split by responsibility; all first-party runtime source files now
remain below 1,000 lines. Report IPC registration is separate from window code.

Daily snapshot format 2 stores per-UTC-month contributions plus durable partition
generations. Appends, replacements, removals and transaction recovery update the
affected generations before source writes. A tracked mutation rebuilds only
changed partitions, then merges local-day/provider/model contributions. Unknown
external changes trigger a full canonical read with global ID deduplication.
Checksums, exact-range fallbacks, offset timestamp handling and archive exclusion
remain covered by regressions. Metadata-only checkpoints preserve the cache.

### Matched A/B analytics and incremental reads

Windows, Node 22.23.4, native TypeScript 7.0.2 on both sides. The baseline source
was extracted from HEAD into an ignored isolated directory and compiled with the
same compiler/dependencies. Each sample uses a fresh process and synthetic data;
no test, package build or Sandbox ran concurrently. Analytics freezes its clock
to the fixture end date because sparklines otherwise change across midnight.
All before/after hashes match (daily numeric values rounded to six decimals).

| Workload | Baseline samples (ms) | Updated samples (ms) | Median before → after |
| --- | --- | --- | --- |
| Full Analytics, 10,000 events | 360 / 370 / 373 | 292 / 288 / 287 | 370 → 288 ms |
| Full Analytics, 100,000 events | 2,390 / 2,367 / 2,359 | 1,791 / 1,778 / 1,799 | 2,367 → 1,791 ms |
| Daily read after one changed month, 100,000 events | 1,475 / 1,525 / 1,487 | 109 / 104 / 105 | 1,487 → 105 ms |

Full Analytics improved by about 24% in the larger fixture. Its RSS was
241–245 MiB before and 247–249 MiB after; this change does not reduce full-task
memory. Incremental reads dropped from 12 JSONL reads to one and about 14 times
less latency; RSS in that fixture was 253–256 MiB before and 206–208 MiB after.

Analytics timing excludes input generation, module loading, disk reads and
renderer painting. The incremental benchmark warms the initial snapshot and
performs the source mutation outside the timed section, then times a new store
instance reading the updated daily data. It includes locks, cache/source reads
and aggregation. It does not measure ingestion/write latency or cold physical
storage. Synthetic timing is evidence for these paths, not a UI latency promise.

The existing daily-report benchmark also passed unchanged canonical-result and
zero-JSONL-read warm assertions. Observed initial snapshot creation was 1,805 ms
before and 1,067 ms after (single samples); warm report medians were 103 ms and
76 ms. These single cold samples do not establish a latency distribution.

Reproduce after building:

```powershell
node tools/benchmark-analytics.cjs
node tools/benchmark-rollups.cjs
node tools/benchmark-incremental-rollups.cjs
```

`QB_BENCHMARK_DIST` optionally selects an isolated compiled baseline for the
analytics/incremental tools. Both versions must use the same runtime and compiler.
Remaining work: measure canonical partition cloning, long-running cache memory
and logging event-loop latency. Full ingestion/reconciliation still scans canonical
history in several paths; incremental daily reads do not remove that write cost.


Final correctness validation passed 1,545 tests, strict typechecking, lint, build,
coverage, isolated Electron rendering and real installed update acceptance in
Windows Sandbox. The last UI follow-up reloads an active invalidated view and
renders prefetched replacement data on tab reentry; it does not alter the worker
or rollup workloads measured above.


## Final review corrections — 2026-11-15

Snapshot format 3 records whether each full snapshot was independent of global
ID deduplication. An ambiguous snapshot can reuse unchanged rows, but a mutation
requires a full canonical rebuild. Managed writers also invalidate the global
epoch when raw partitions contain duplicate IDs, covering external edits masked
by a subsequent managed write. Once duplicates are resolved, independent monthly
rebuilds resume. No canonical usage format changed.

Partial instant-range fallback now retains only the original aggregate group,
preventing separately stored offset events from being counted twice. Application
log stat/rotation/append operations now share the archive application lock.

Fresh-process benchmark verification after these correctness fixes preserved
all result hashes: full Analytics medians were 285 ms (10,000 events) and
1,776 ms (100,000 events); the updated daily read after one changed month had
105 / 108 / 108 ms samples (108 ms median) and exactly one JSONL read per sample.
The warm daily-report assertion still requires zero JSONL reads. The documented
benchmark timing boundaries and synthetic-data limitations above still apply.

Final review verification passed 1,556 tests, strict typechecks, lint, build,
coverage, isolated real Electron rendering and the installed Windows Sandbox
update test. The duplicate and offset regressions use canonical-event aggregates
as the reference; the logger test holds the archive lock until queued logging
has demonstrably waited. Details are in `docs/reviews/2026-11-15-maintenance-final-review.md`.

## Import, reconciliation and retention — 2026-11-15

### Workloads and feedback loop

Baseline: `bdb37e8bf315518bdeb875b610e982b8b3006555`, compiled with the same
TypeScript 7.0.2 dependencies as the updated tree. Windows, Node 22.23.4/npm
11.21.2. `tools/compare-write-performance.cjs` alternates three fresh baseline
and updated processes per size and workload. No QuotaBar tests, build, Sandbox
or soak process ran concurrently with the timing comparison. Data generation,
module loading and explicit garbage collection are outside measured operations;
ordinary allocation/GC, locks, reads and writes inside the operation are included.
Filesystem pages may be cached by Windows.

The store fixture contains 100,000 or 250,000 events from both providers across
12 UTC months. The end-to-end fixture contains the same event counts in 100 real
Claude JSONL source files, with a deterministic local price-enrichment callback.
The pricing lookup/network itself is not timed. It measures initial ingestion,
the first unchanged pass (loading the newly written state), a subsequent warm
unchanged pass and the first changed source. The latter can still require loading
canonical partitions that were invalidated by the initial write; it is not a
steady-state append-only latency claim.

ZIP creation is outside import timing. The measured stage includes validation,
backup of an existing equally large destination and staging. Apply includes the
normal verified replacement/cleanup. A destination-only event must disappear,
and a previously warmed store instance must observe the imported canonical data.
All baseline/current canonical event hashes match at both sizes. Store operation
counts and final contents also match independently constructed expected events;
archive timestamps and ZIP bytes themselves are not compared.

CPU profiles identified canonical JSON comparison as the largest store-level
self-time and recursive field sorting/serialization in cost-only enrichment
validation as the largest ingestion self-time. The cache churn loop initially
failed because every one of 512 historical source files remained retained.

### Changes

- Sanitized record equality now compares every scalar and nested legacy target
  directly; an exhaustive TypeScript key map prevents new scalar fields being
  omitted. Canonical serialization, ordering, revisions and persisted formats
  remain the reference for writes and hashes.
- Internal store readers borrow owned partition records. Public reads and legacy
  builders still clone, including nested targets. Tests mutate returned objects
  and prove the cache, revision and subsequent reconciliation remain unchanged.
- Cost-only enrichment compares immutable keys/values structurally, avoiding
  recursive sorting and string allocation. Enrichment receives separate copies:
  two failing regressions showed that in-place token/model mutations previously
  changed the very reference used for validation. Source ingestion and stored
  cost repair now reject those mutations without committing them. Reordered
  keys and legitimate cost changes remain accepted; extra non-cost keys are rejected.
- Each source parse cache now uses LRU eviction with at most 128 files and
  100,000 array items, skips oversized results, and drops entries for missing
  files before fallback parsing. These limits count entries/items, not bytes.

### Matched operation medians

All values are milliseconds, before → after, with three samples per cell.

| Operation | 100,000 events | 250,000 events |
| --- | --- | --- |
| Initial real JSONL ingestion | 4,860 → 2,812 | 11,319 → 7,021 |
| Full unchanged store reconciliation | 767 → 406 | 1,899 → 1,001 |
| Store bulk upsert | 835 → 810 | 2,022 → 2,020 |
| One-event store append, warm | 111 → 87 | 283 → 185 |
| One-event store update, warm | 132 → 108 | 349 → 238 |
| Empty store reconciliation | 104 → 90 | 361 → 194 |
| First unchanged ingestion after initial write | 278 → 278 | 588 → 611 |
| Warm unchanged ingestion | 74 → 72 | 122 → 124 |
| First changed source after initial ingestion | 852 → 766 | 1,979 → 1,853 |
| ZIP import stage, existing destination and backup | 3,278 → 3,090 | 7,486 → 7,516 |
| ZIP import apply | 1,009 → 963 | 1,756 → 1,738 |

Initial ingestion improved by approximately 42%/38%; full reconciliation by
approximately 47% at both sizes. Bulk writes, unchanged ingestion and archive
import are effectively unchanged in this fixture. Smaller changes still build
history-wide ID/source-ownership maps; no new persistent index was introduced.
Archive validation, backup, checksums, locking and rollback remain part of the path.

The store filesystem counters cover its injected readFile/writeFile calls,
including staged-file verification; they do not include every root-lock or
rollup-marker operation. Whole-process max RSS in benchmark output also includes
fixture construction and canonical-hash verification, so it is not an operation's
peak memory measurement.

### Parse-cache retention

`node --expose-gc tools/benchmark-cache-churn.cjs`, one fresh process per version,
512 distinct synthetic files with 256 parsed events each. Post-GC heap:

| Files visited | Before | After |
| --- | --- | --- |
| 128 | 21.28 MiB | 21.29 MiB |
| 256 | 38.09 MiB | 21.28 MiB |
| 384 | 54.89 MiB | 21.28 MiB |
| 512 | 71.68 MiB | 21.28 MiB |

The oldest file is reparsed after eviction. The updated heap stays flat after
cache capacity is reached, about 70% below the baseline's final heap in this
fixture. This does not cap the canonical partition cache or the memory of a
single oversized result while its caller is using it.

### Thirty-minute active-use retention tests

Both tests used 100,000 initial events and real elapsed time, with full tests,
coverage, package builds and isolated Sandbox acceptance running concurrently.
These are stability/load observations, not isolated latency comparisons.

| Test | Elapsed time | Work completed | Retention after warmup |
| --- | --- | --- | --- |
| Runtime modules | 1,801 seconds | 897 cycles, 90 canonical appends, rotating source files, main/renderer cache loads and invalidation, asynchronous log rotation | Live post-GC/post-invalidation heap 64.19–64.69 MiB; source cache at most 128 files |
| Real Electron window | 1,802 seconds | 180 cycles, 18 canonical appends, seven tabs, both sizes, worker queries and ingestion invalidation | Renderer heap 6.59–7.76 MiB; main heap 37.74–37.94 MiB; six charts and 2,503 DOM nodes |

Runtime figures exclude the first three minutes of cache warmup; Electron figures
exclude the first eight minutes. The runtime test's live heap range is only
0.50 MiB. Its 3,588 rotating files produced 918,528 parsed fixture records; cold
entries were evicted throughout. All final canonical events and daily aggregates
matched. The final log batch was present, with observed log size below 5,000,000
bytes. The live heap range was checked independently from the final measurement,
which can release caches no longer referenced after the workload ends.

Runtime event-loop p99 after warmup was 32–44 ms and the largest sampled stall
121 ms. The diagnostic timer resolution is 20 ms; the workload also includes
explicit GC and host contention. These figures do not isolate logging latency.
Runtime process RSS ranged from 149.80 to 189.44 MiB after warmup and includes
allocator behavior; it is not a retained-heap or whole-Electron memory limit.

The Electron test ran the real production IPC handlers, worker and Chromium DOM
in a synthetic home. Its active-use fixture disables background throttling and
restores a minimized test window, preventing another acceptance window from
pausing the UI workload. It had no renderer errors or continued chart/DOM growth.
This does not measure idle power use, GPU memory or multi-day production behavior.

Artifacts are ignored under `package-output/performance-ingestion/`: comparison
JSONL, CPU profiles, cache churn samples, both soak JSON reports and Electron
start/end screenshots. Reproduction commands and precise boundaries are in
TESTING.md. Remaining work includes multi-day runs, larger source-file counts,
root-switch retention and measured ID/source-ownership indexing opportunities.

### Final functional verification

Strict typechecks, lint, 1,566 tests, selected-scope coverage, build, the standard
real Electron smoke and all Windows package targets passed. Both final isolated
installed-update runs used the normal production entry point and passed actual
main-process relaunch, settings retention and byte-identical canonical usage.
The acceptance harness now excludes Chromium children when observing relaunch.
Earlier concurrently loaded Sandbox startup aborts remain an unconfirmed test
finding; saturated startup needs its own controlled comparison. See TESTING.md
for exact artifact directories and acceptance boundaries.

# Local reports and status

Use **History** to investigate an amount or a slow task. Use `--report` to reproduce a usage report and `--status` to read the last cached quota measurement. Neither command starts the tray, contacts a provider, imports logs or repairs the data store.

## Separate projects with the same folder name

New entries can carry a project identifier derived from the absolute working directory recorded by the client. Two directories named `api` can therefore appear as separate projects. QuotaBar normalizes Windows separators, dot segments and case. POSIX paths are case-sensitive. Moving a project to another directory can create a new group. A short suffix distinguishes projects even if you give them the same name.

1. Open **History → Projects** and expand the project.
2. With **Settings → Hide email addresses, aliases and project names** off, enter a **Local name** and choose **Save name**. Choose **Reset** to show the original folder name again.
3. Choose **View project history** to filter the other views. A name change keeps the project selected.

Local names are optional, limited to 32 characters and kept in `%USERPROFILE%\.quotabar-win\project-names.json`. They stay on this PC and are excluded from portable backups created with **Export data**. A portable usage archive can contain folder labels and the full project hash. Treat it as private. A deterministic hash can link entries across archives and can be tested against a known path.

Older entries without an identifier retain their original grouping by folder name. They stay separate from newly identified projects. Unattributed records appear under **Unknown project**. QuotaBar leaves the saved records alone when you rename a project, compare prices or analyze turns.

## Inspect prices and completed work

Set the dates, **Time zone**, provider and optional project filter. Open **History → Insights**.

- In **Price details**, expand a model to see the source of the saved price, the observed and pricing models, service tier, effective comparison rates per million tokens, cache lifetimes and gaps. Separate rows can represent different rates or evidence for the same model.
- **Saved rates** uses local pricing records whose checksum matches the stored reference. **Bundled rates** uses the offline table with the known tier. **Bundled · Standard tier** applies that table at standard speed. An unknown tier uses standard speed for the comparison and stays marked unknown in the saved data.
- **Difference** covers only entries with both a complete saved price and a comparison price. The two displayed subtotals can cover different entries. A recorded $0.43 and a recalculated $0.60 for one entry give a difference of +$0.17. The saved amount remains $0.43.
- Select **All** or **Codex**, then **Analyze turns** to check local Codex logs on demand. **Cancel** stops the scan. Progress, sample counts and gaps explain how much of the selection could be verified. Missing logs, changed files, incomplete records and ambiguous matches can limit coverage. A project filter excludes sessions spanning multiple projects when a turn cannot be assigned safely.
- Timing uses the completion date. Costs use the request date. First-token time may include internal reasoning. Output tokens per second include waits and tool calls. A dash means no usable measurement. A measured zero is displayed as zero. Only aggregates reach the dashboard. Prompts, commands, results, log paths and raw session identifiers stay out of the results.

See [calculation rules](how-quotabar-calculates.md#history-tab-cost-and-token-chart) for denominators and sampling.

## Repeat a report

In PowerShell, run the executable from its installation or extracted ZIP directory. Piping captures standard output from the Windows application. Use `Out-String` to pass one JSON document to the parser even when the host emits a leading blank line.

```powershell
& '.\QuotaBar.exe' --report --since 2026-03-01 --until 2026-03-31 --timezone Europe/Vienna --provider codex --group projects --format json --no-cost | Out-String | ConvertFrom-Json
& '.\QuotaBar.exe' --status --provider codex | Out-String | ConvertFrom-Json
```

From a source checkout after `npm run build`, use the same options with Node.

```powershell
node dist/reports/command.js --report --help
node dist/reports/command.js --report --since 2026-03-29 --until 2026-03-29 --timezone Europe/Vienna --provider all --group sessions --format csv
node dist/reports/command.js --status --provider claude
```

| Report option | Meaning | Default |
| --- | --- | --- |
| `--since` and `--until` | Inclusive calendar dates in `YYYY-MM-DD` format | Available history |
| `--timezone` | A supported time zone such as `Europe/Vienna` or `UTC` | System time zone |
| `--provider` | `all`, `claude`, `codex` | `all` |
| `--group` | `hourly`, `daily`, `weekly`, `monthly`, `projects`, `sessions` | `daily` |
| `--format` | `json` or `csv` | `json` |
| `--no-cost` | Omit money and price coverage fields, including totals | Include known costs |

Weeks start on Monday. Hourly reports return the latest 168 populated buckets at most. Insights cover the entire selected date range. Session reports use the requested range. To reproduce a single day from the dashboard, give both dates the same value. Empty periods are omitted. An empty selection produces an empty JSON result or a CSV header. Successful commands exit with code 0. Code 2 means invalid options. Code 1 indicates an execution or read failure. Retry after a refresh if the store was changing.

The command always uses anonymous project and session labels. Numbers are local to the result and can change between runs. In **History → Export**, the two **No costs** choices offer equivalent field suppression. In Insights, Export uses the selected period resolution. Timing records and price comparisons are excluded. The desktop app asks separately before including project names for one file. That choice may reveal local aliases, folder names and short identifying suffixes. Review dates, model labels and volumes before sharing any report.

## Read the cached quota

`--status` accepts only `--provider` or `--help`. In a source checkout, the PowerShell helper also works without a build. For an installed copy, use `.\resources\quotabar-status.ps1`.

```powershell
.\tools\quotabar-status.ps1 -Provider codex -Detailed
.\tools\quotabar-status.ps1 -Provider codex -Snapshot
```

The default text and `-Json` keep the compact format. `-Detailed` includes age and reset times. `-Snapshot` and `--status` emit one line following the [v1 JSON schema](quotabar-status.schema.json). The cache covers primary readings. The command never refreshes them. An empty `providers` array means no usable cached reading matched the request.

```json
{"schemaVersion":1,"generatedAt":"2026-03-29T10:00:00.000Z","providers":[{"provider":"codex","account":"Codex 1","status":"ok","measuredAt":"2026-03-29T09:59:30.000Z","ageSeconds":30,"windows":[{"name":"fiveHour","usedPercent":100,"remainingPercent":0,"resetsAt":"2026-03-29T11:00:00.000Z"}]}]}
```

- `generatedAt` marks the local read. `measuredAt` is the original successful observation in UTC. `ageSeconds` counts whole seconds at generation time. Missing or unreliable times can be null.
- `account` is an anonymous ordinal within a provider for this result. Always select by provider and window name. Do not treat the ordinal as a permanent account identifier.
- `ok` means the cached observation is at most ten minutes old. `stale` covers older values, previously marked stale data, missing timestamps and timestamps more than one minute ahead. `unavailable` has no usable windows. A later successful read is needed to restore freshness.
- Windows can be `session`, `fiveHour`, `weekly`, `monthly` or `credits`. Each has a valid percentage used, its complement remaining and an optional UTC reset time. Unknown reset times are null. Missing windows have no reading.

## Optional Home Assistant file sensor

Use only a dedicated directory already available to your local consumer. Keep the QuotaBar data directory, provider homes and raw cache private. The following example writes a single sanitized file in the current directory. Each invocation replaces that file. No server, publishing schedule or automation is installed.

```powershell
.\tools\quotabar-status.ps1 -Provider codex -Snapshot | Set-Content -LiteralPath .\quotabar-status.json -Encoding ascii
```

The [Home Assistant File sensor](https://www.home-assistant.io/integrations/file/) reads the last line of a file in an allowed directory. Select the sensor's file path as seen by Home Assistant and use the following value template for the remaining five-hour Codex percentage. The template checks [measurement time](https://www.home-assistant.io/template-functions/as_timestamp/) at each evaluation. An ambiguous account, an expired reading or a missing window yields `unknown`. A real 0% remains valid.

```jinja
{% set doc = value_json if value_json is defined and value_json is mapping else {} %}
{% set readings = doc.get('providers') %}
{% set codex = readings | select('mapping') | selectattr('provider', 'defined')
   | selectattr('provider', 'eq', 'codex') | list if readings is sequence else [] %}
{% set reading = codex[0] if doc.get('schemaVersion') == 1 and codex | count == 1 else {} %}
{% set age = as_timestamp(now()) - as_timestamp(reading.get('measuredAt'), 0) %}
{% set windows = reading.get('windows') %}
{% set five = windows | select('mapping') | selectattr('name', 'defined')
   | selectattr('name', 'eq', 'fiveHour') | list if windows is sequence else [] %}
{% set left = five[0].get('remainingPercent') if five | count == 1 else none %}
{{ left if reading.get('status') == 'ok' and -60 <= age <= 600
   and left is number and left is not boolean and 0 <= left <= 100 else 'unknown' }}
```

Refresh the file independently if you need current readings. Check the sensor's update interval as well. A consumer that never re-reads or re-evaluates the file can keep showing an old result.

# Local, read-only status line for shells and Claude Code. No provider requests.
[CmdletBinding()]
param(
    [ValidateSet('all','claude','codex')]
    [string] $Provider = 'all',
    [switch] $Json
)
$ErrorActionPreference = 'Stop'
$cache = Join-Path $env:USERPROFILE '.quotabar-win\cache\usage-snapshots.json'
$rows = @()
try {
    $snapshots = Get-Content -LiteralPath $cache -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($item in $snapshots) {
        if ($item.provider -notin @('claude','codex') -or ($Provider -ne 'all' -and $Provider -ne $item.provider)) { continue }
        $stamp = if ($item.status -eq 'stale') { $item.measuredAt } else { $item.updatedAt }
        $time = [DateTimeOffset]::MinValue
        if ($stamp -is [DateTime]) {
            $time = [DateTimeOffset]$stamp
            $valid = $true
        } else {
            $valid = [DateTimeOffset]::TryParse([string]$stamp, [ref]$time)
        }
        $age = ([DateTimeOffset]::UtcNow - $time).TotalMinutes
        $status = if ($item.status -notin @('ok','stale')) { 'unavailable' }
                  elseif ($item.status -eq 'stale' -or !$valid -or $age -gt 10 -or $age -lt -1) { 'stale' }
                  else { 'ok' }
        $values = [ordered]@{}
        if ($status -ne 'unavailable') {
            foreach ($window in $item.windows) {
                if ($window.name -notin @('fiveHour','weekly') -or $null -eq $window.usedPercent) { continue }
                $number = [double]$window.usedPercent
                if ($number -ge 0 -and $number -le 100) {
                    $key = if ($window.name -eq 'fiveHour') { '5h' } else { 'week' }
                    $values[$key] = [Math]::Round($number, 1)
                }
            }
        }
        $label = if ($item.provider -eq 'claude') { 'Claude' } else { 'Codex' }
        $rows += [PSCustomObject]@{ provider = $label; status = $status; usedPercent = $values }
    }
} catch {
    $rows = @()
}
if ($Json) {
    ConvertTo-Json -InputObject $rows -Depth 4 -Compress
} elseif ($rows.Count -eq 0) {
    'QuotaBar: no cached readings'
} else {
    $sections = foreach ($row in $rows) {
        $parts = foreach ($field in $row.usedPercent.GetEnumerator()) { "$($field.Key) $($field.Value)%" }
        $suffix = if ($row.status -eq 'ok') { '' } else { " [$($row.status)]" }
        "$($row.provider) $($parts -join ' ')$suffix".Trim()
    }
    $sections -join ' | '
}

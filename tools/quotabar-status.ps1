# Local, read-only status line for shells and monitoring. No provider requests.
[CmdletBinding(DefaultParameterSetName='Compact')]
param(
    [ValidateSet('all','claude','codex')]
    [string] $Provider = 'all',
    [Parameter(ParameterSetName='LegacyJson')][switch] $Json,
    [Parameter(ParameterSetName='Versioned')][switch] $Snapshot,
    [Parameter(ParameterSetName='Details')][switch] $Detailed
)
$ErrorActionPreference = 'Stop'
$cache = Join-Path $env:USERPROFILE '.quotabar-win\cache\usage-snapshots.json'
$now = [DateTimeOffset]::UtcNow
$iso = "yyyy-MM-dd'T'HH:mm:ss.fff'Z'"
$culture = [Globalization.CultureInfo]::InvariantCulture

function ConvertTo-QuotaBarTimestamp($Value) {
    if ($Value -is [DateTime]) {
        $time = [DateTimeOffset]$Value
    } elseif ($Value -is [DateTimeOffset]) {
        $time = $Value
    } else {
        $time = [DateTimeOffset]::MinValue
        if ($Value -isnot [string] -or $Value -cnotmatch '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$' -or
            ![DateTimeOffset]::TryParse($Value, $culture, [Globalization.DateTimeStyles]::None, [ref]$time)) { return $null }
    }
    return $time.ToUniversalTime()
}

$rows = @()
$providers = @()
$ordinals = @{ claude = 0; codex = 0 }
try {
    $file = Get-Item -LiteralPath $cache
    if ($file.Length -gt 2MB -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        ($file.Directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid cache' }
    $raw = Get-Content -LiteralPath $cache -Raw -Encoding UTF8
    if (!$raw.TrimStart().StartsWith('[')) { throw 'Invalid cache' }
    $snapshots = $raw | ConvertFrom-Json
    foreach ($item in $snapshots) {
        if ($item.provider -isnot [string] -or $item.provider -cnotin @('claude','codex') -or
            ($Provider -ne 'all' -and $Provider -ne $item.provider) -or $item.status -isnot [string] -or
            $item.windows -isnot [array] -or $null -eq $item.updatedAt) { continue }
        $stamp = if ($item.status -ceq 'stale') { $item.measuredAt } elseif ($item.status -ceq 'ok') { $item.updatedAt } else { $null }
        $time = ConvertTo-QuotaBarTimestamp $stamp
        $measured = if ($null -ne $time) { $time.ToString($iso, $culture) } else { $null }
        $age = if ($null -ne $time) { ($now - $time).TotalSeconds } else { $null }
        $seconds = if ($null -ne $age -and $age -ge -60) { [Math]::Max(0.0, [Math]::Floor($age)) } else { $null }
        $status = if ($item.status -cnotin @('ok','stale')) { 'unavailable' }
                  elseif ($item.status -ceq 'stale' -or $null -eq $seconds -or $age -gt 600) { 'stale' }
                  else { 'ok' }
        $values = [ordered]@{}
        $windows = @()
        $seen = @{}
        if ($status -ne 'unavailable') {
            foreach ($window in $item.windows) {
                if ($window.name -isnot [string] -or $window.name -cnotin @('session','fiveHour','weekly','monthly','credits') -or
                    $seen.ContainsKey($window.name) -or $null -eq $window.usedPercent -or
                    $window.usedPercent -isnot [ValueType] -or $window.usedPercent -is [bool]) { continue }
                $number = [double]$window.usedPercent
                if ($number -ge 0 -and $number -le 100) {
                    $seen[$window.name] = $true
                    $tenths = [Math]::Floor($number * 10 + 0.5)
                    $reset = ConvertTo-QuotaBarTimestamp $window.resetsAt
                    $resetsAt = if ($null -ne $reset) { $reset.ToString($iso, $culture) } else { $null }
                    $windows += [PSCustomObject]@{ name = $window.name; usedPercent = $tenths / 10
                        remainingPercent = (1000 - $tenths) / 10; resetsAt = $resetsAt }
                    if ($window.name -in @('fiveHour','weekly')) {
                        $key = if ($window.name -eq 'fiveHour') { '5h' } else { 'week' }
                        $values[$key] = $tenths / 10
                    }
                }
            }
        }
        $label = if ($item.provider -eq 'claude') { 'Claude' } else { 'Codex' }
        $ordinals[$item.provider]++
        $providers += [PSCustomObject]@{ provider = $item.provider; account = "$label $($ordinals[$item.provider])"
            status = $status; measuredAt = $measured; ageSeconds = $seconds; windows = $windows }
        $rows += [PSCustomObject]@{ provider = $label; status = $status; usedPercent = $values }
    }
} catch {
    $rows = @()
    $providers = @()
}
if ($Snapshot) {
    $result = [PSCustomObject]@{ schemaVersion = 1; generatedAt = $now.ToString($iso, $culture); providers = $providers }
    ConvertTo-Json -InputObject $result -Depth 6 -Compress
} elseif ($Json) {
    ConvertTo-Json -InputObject $rows -Depth 4 -Compress
} elseif ($rows.Count -eq 0) {
    'QuotaBar: no cached readings'
} elseif ($Detailed) {
    foreach ($entry in $providers) {
        $ageText = if ($null -eq $entry.ageSeconds) { 'age unknown' } else { "age $($entry.ageSeconds)s" }
        $parts = foreach ($window in $entry.windows) {
            $resetText = if ($window.resetsAt) { $window.resetsAt } else { 'unknown' }
            "$($window.name) $($window.usedPercent)% (reset $resetText)"
        }
        "$($entry.account) [$($entry.status), $ageText] $($parts -join ' | ')".Trim()
    }
} else {
    $sections = foreach ($row in $rows) {
        $parts = foreach ($field in $row.usedPercent.GetEnumerator()) { "$($field.Key) $($field.Value)%" }
        $suffix = if ($row.status -eq 'ok') { '' } else { " [$($row.status)]" }
        "$($row.provider) $($parts -join ' ')$suffix".Trim()
    }
    $sections -join ' | '
}

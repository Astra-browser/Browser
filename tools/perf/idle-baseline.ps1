# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
#
# Idle memory, measured exactly as docs/astra/PLAN-160-PERF.md defines it:
# fresh profile, launched to the homepage, untouched, at most one sample per
# second, summed over the process tree. Working set, private working set and
# commit charge are captured separately and never mixed.
#
#   .\tools\perf\idle-baseline.ps1 -Binary D:\astra-build\obj-160-windows\dist\bin\firefox.exe -OutDir out\idle-u1\before
#
# The summary's `private_ws_mb` (sum of WorkingSetPrivate) is the headline
# number; `working_set_mb` sums WorkingSet64 and counts shared pages once per
# process, so it is not comparable to a private-footprint figure.

param(
    [Parameter(Mandatory = $true)][string]$Binary,
    [Parameter(Mandatory = $true)][string]$OutDir,
    [int]$Seconds = 60,
    [int]$IntervalMs = 1000,
    [string]$Profile
)

$ErrorActionPreference = "Stop"

if ($IntervalMs -lt 1000) {
    throw "idle sampling must be <= 1 sample/s (IntervalMs >= 1000), got $IntervalMs"
}
if (-not (Test-Path -LiteralPath $Binary)) {
    throw "binary not found: $Binary"
}

$Binary = (Resolve-Path -LiteralPath $Binary).Path
$OutDir = [System.IO.Path]::GetFullPath($OutDir)
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
if (-not $Profile) {
    $Profile = Join-Path $env:TEMP ("astra-idle-" + [guid]::NewGuid().ToString("N"))
}
$Profile = [System.IO.Path]::GetFullPath($Profile)
if (Test-Path -LiteralPath $Profile) {
    Remove-Item -LiteralPath $Profile -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $Profile | Out-Null

$SamplesPath = Join-Path $OutDir "samples.jsonl"
$SummaryPath = Join-Path $OutDir "summary.json"
$TablePath = Join-Path $OutDir "summary.md"
$StderrPath = Join-Path $OutDir "stderr.log"

function Get-Tree([int]$RootPid) {
    $all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine
    $byParent = @{}
    foreach ($p in $all) {
        $key = [int]$p.ParentProcessId
        if (-not $byParent.ContainsKey($key)) { $byParent[$key] = @() }
        $byParent[$key] += $p
    }
    $seen = @{}
    $queue = [System.Collections.Generic.Queue[int]]::new()
    $queue.Enqueue($RootPid)
    $ordered = @()
    while ($queue.Count -gt 0) {
        $pidNow = $queue.Dequeue()
        if ($seen.ContainsKey($pidNow)) { continue }
        $seen[$pidNow] = $true
        $match = $all | Where-Object { [int]$_.ProcessId -eq $pidNow }
        if ($match) { $ordered += $match }
        if ($byParent.ContainsKey($pidNow)) {
            foreach ($child in $byParent[$pidNow]) { $queue.Enqueue([int]$child.ProcessId) }
        }
    }
    return $ordered
}

function Get-Role($proc) {
    $cmd = [string]$proc.CommandLine
    if ($cmd -match '--type=([a-zA-Z]+)') { return $Matches[1] }
    if ($cmd -match '-contentproc') {
        $tokens = $cmd.Trim() -split '\s+'
        $last = $tokens[-1]
        if ($last -match '^[a-z]+$') { return $last }
    }
    return "parent"
}

$launchArgs = @("-profile", $Profile, "-no-remote")
$existing = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $Binary }
if ($existing) {
    throw "another instance of $Binary is already running (pid $($existing[0].ProcessId)); stop it so the sample is one browser"
}
$launchedAt = Get-Date
$proc = Start-Process -FilePath $Binary -ArgumentList $launchArgs -PassThru `
    -RedirectStandardOutput (Join-Path $OutDir "stdout.log") `
    -RedirectStandardError $StderrPath
Write-Host "launched pid=$($proc.Id) profile=$Profile"
Write-Host "waiting 8 s for the homepage first paint"
Start-Sleep -Seconds 8

# Firefox on Windows can hand the launched image to a new parent process, so
# resolve the live main process by image path instead of trusting the id that
# Start-Process returned. Content processes use the same image path and are
# excluded by their -contentproc switch.
$main = Get-CimInstance Win32_Process | Where-Object {
    $_.ExecutablePath -eq $Binary -and $_.CommandLine -notmatch '-contentproc'
} | Sort-Object CreationDate -Descending | Select-Object -First 1
if (-not $main) {
    throw "the browser did not stay running from $Binary"
}
$rootPid = [int]$main.ProcessId
Write-Host "main pid=$rootPid"

$sw = New-Object System.IO.StreamWriter($SamplesPath, $false)
$sw.AutoFlush = $true
try {
    $tick = 0
    while ($tick -lt $Seconds) {
        $t0 = Get-Date
        $rows = @()
        $tree = Get-Tree $rootPid
        $perf = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process
        $procTable = Get-Process -ErrorAction SilentlyContinue
        $ws = 0.0; $privateWs = 0.0; $commit = 0.0
        foreach ($p in $tree) {
            $id = [int]$p.ProcessId
            $perfRow = $perf | Where-Object { [int]$_.IDProcess -eq $id -and $_.Name -ne "_Total" } | Select-Object -First 1
            $processRow = $procTable | Where-Object { $_.Id -eq $id } | Select-Object -First 1
            if (-not $processRow) { continue }
            $rowWs = [double]$processRow.WorkingSet64 / 1MB
            $rowCommit = [double]$processRow.PrivateMemorySize64 / 1MB
            $rowPrivateWs = if ($perfRow) { [double]$perfRow.WorkingSetPrivate / 1MB } else { 0.0 }
            $ws += $rowWs; $commit += $rowCommit; $privateWs += $rowPrivateWs
            $rows += [ordered]@{
                pid = $id
                role = Get-Role $p
                ws_mb = [math]::Round($rowWs, 1)
                private_ws_mb = [math]::Round($rowPrivateWs, 1)
                commit_mb = [math]::Round($rowCommit, 1)
            }
        }
        $record = [ordered]@{
            ts = ([DateTimeOffset](Get-Date).ToUniversalTime()).ToUnixTimeMilliseconds()
            elapsed_s = [math]::Round(((Get-Date) - $launchedAt).TotalSeconds, 1)
            processes = $rows.Count
            working_set_mb = [math]::Round($ws, 1)
            private_ws_mb = [math]::Round($privateWs, 1)
            commit_mb = [math]::Round($commit, 1)
            proc = $rows
        }
        $sw.WriteLine(($record | ConvertTo-Json -Depth 5 -Compress))
        $tick++
        $sleep = $IntervalMs - ((Get-Date) - $t0).TotalMilliseconds
        if ($sleep -gt 0) { Start-Sleep -Milliseconds ([int]$sleep) }
    }
} finally {
    $sw.Close()
    try { Stop-Process -Id $rootPid -Force -ErrorAction SilentlyContinue } catch {}
    try { & taskkill.exe /PID $rootPid /T /F 2>$null | Out-Null } catch {}
    # The launcher hand-off can orphan children outside the sampled tree.
    Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $Binary } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

$samples = Get-Content $SamplesPath | ForEach-Object { $_ | ConvertFrom-Json }
$last = $samples[-1]
$window = $samples | Select-Object -Last ([math]::Min(10, $samples.Count))
function Get-Median($values) {
    $sorted = @($values | Sort-Object)
    if ($sorted.Count -eq 0) { return $null }
    $mid = [int][math]::Floor($sorted.Count / 2)
    if ($sorted.Count % 2 -eq 1) { return $sorted[$mid] }
    return ($sorted[$mid - 1] + $sorted[$mid]) / 2
}
$summary = [ordered]@{
    binary = $Binary
    profile = $Profile
    method = "fresh profile; launched to the homepage with no URL; untouched; $IntervalMs ms sample interval (<= 1/s); process tree from the launched PID; sums over the tree, no shared-page dedup"
    started_utc = $launchedAt.ToUniversalTime().ToString("o")
    samples = $samples.Count
    final = $last
    last_10_median = [ordered]@{
        processes = Get-Median ($window | ForEach-Object { $_.processes })
        working_set_mb = Get-Median ($window | ForEach-Object { $_.working_set_mb })
        private_ws_mb = Get-Median ($window | ForEach-Object { $_.private_ws_mb })
        commit_mb = Get-Median ($window | ForEach-Object { $_.commit_mb })
    }
    definition = @{
        private_ws_mb = "sum of Win32_PerfFormattedData_PerfProc_Process.WorkingSetPrivate over the process tree (headline)"
        working_set_mb = "sum of Process.WorkingSet64 over the process tree (shared pages counted once per process)"
        commit_mb = "sum of Process.PrivateMemorySize64 over the process tree (commit charge)"
    }
}
$summary | ConvertTo-Json -Depth 6 | Set-Content -Path $SummaryPath -Encoding UTF8

$lines = @(
    "# Astra idle memory",
    "",
    "- Binary: ``$Binary``",
    "- Profile: ``$Profile`` (deleted before launch; fresh first run)",
    "- Method: $($summary.method)",
    "- Headline: **$($summary.last_10_median.private_ws_mb) MB private WS** (median of the last 10 samples); $($last.private_ws_mb) MB at the final sample",
    "- Working set: $($last.working_set_mb) MB (final sample), not comparable to a private-footprint figure",
    "- Commit charge: $($last.commit_mb) MB (final sample)",
    "- Processes: $($last.processes)",
    "",
    "| definition | value |",
    "|---|---:|",
    "| private WS MB (sum WorkingSetPrivate) | $($summary.last_10_median.private_ws_mb) |",
    "| working set MB (sum WorkingSet64) | $($summary.last_10_median.working_set_mb) |",
    "| commit MB (sum PrivateMemorySize64) | $($summary.last_10_median.commit_mb) |",
    "",
    "## Final sample per process",
    "",
    "| PID | role | working set MB | private WS MB | commit MB |",
    "|---:|---|---:|---:|---:|"
)
foreach ($p in $last.proc) {
    $lines += "| $($p.pid) | $($p.role) | $($p.ws_mb) | $($p.private_ws_mb) | $($p.commit_mb) |"
}
$lines | Set-Content -Path $TablePath -Encoding UTF8

Write-Host ""
Write-Host "idle: $($summary.last_10_median.private_ws_mb) MB private WS (median last 10), $($last.private_ws_mb) MB final"
Write-Host "      $($summary.last_10_median.working_set_mb) MB working set, $($summary.last_10_median.commit_mb) MB commit (median last 10)"
Write-Host "wrote $SummaryPath"

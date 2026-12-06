#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Full verification on Windows: contracts, UI checks, then the live probes
  serially against the packaged dev build.

.DESCRIPTION
  The Linux runner (tools/perf/full-suite.sh) needs a Wayland compositor
  (tools/perf/hidden-display.sh); this is the same gate with no compositor:
  variables under test are the platform's own `engine/obj-astra-windows` build.

  Results go to out/full-suite-<UTC stamp>/ (contract-*.log, probe-*.json,
  probe-*.err, probe-*.rc, evidence/<probe>/, profiles/<probe>/, summary.txt,
  results.json). Set ASTRA_SUITE_OUT to choose another directory.

  Build is a separate step (forge build --os windows --faster); pass -Build to
  run the UI bundles and the engine build from here.

  A probe that cannot start is SKIP with the reason (exit 2, or no binary at
  the resolved path), never PASS and never invented.

.PARAMETER SkipBuild
  Re-use the current build (this is the default; -Build opts in).
.PARAMETER SkipLive
  Contracts + UI checks + lint/state only: no browser, no benches.
.PARAMETER SkipPerf
  Skip the benchmark pass.
.PARAMETER Timeout
  Per-probe timeout in seconds (default 420).
.PARAMETER Out
  Results directory (default out/full-suite-<stamp>).

.EXAMPLE
  pwsh -File tools/perf/full-suite.ps1 -SkipLive
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools/perf/full-suite.ps1 --skip-live
#>
# No param() block: the runner accepts `-SkipLive` and `--skip-live` alike from
# both pwsh and powershell, which parameter binding does not.
$ErrorActionPreference = "Continue"
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) {
    $PSNativeCommandUseErrorActionPreference = $false
}

# --- probe plumbing ---------------------------------------------------------
# Windows PowerShell 5.1 leaves Start-Process -PassThru .ExitCode $null after
# WaitForExit(), so every probe used to land in FAIL (rc=) and exit 2 could
# never become SKIP (#37). Each probe therefore runs through a generated .cmd
# that writes %ERRORLEVEL% to a file; the runner never reads .ExitCode.

function Get-AstraProbeRegistry {
    [ordered]@{
        "shell_app_chrome"       = @{ path = "tests/contract/shell_app_chrome.py"; args = "none" }
        "stage"                  = @{ path = "tools/perf/stress/gbrowser_stage_probe.py"; args = "none" }
        "tabs"                   = @{ path = "tools/perf/stress/gbrowser_tabs_probe.py"; args = "none" }
        "p43"                    = @{ path = "tools/perf/stress/gbrowser_p43_probe.py"; args = "none" }
        "multiwindow"            = @{ path = "tools/perf/stress/gbrowser_multiwindow_probe.py"; args = "none" }
        "multi_window_isolation" = @{ path = "tools/marionette-probe/multi-window-isolation-probe.py"; args = "outdir" }
        "downloads_lifecycle"    = @{ path = "tools/marionette-probe/downloads-lifecycle-probe.py"; args = "outdir" }
        "downloads_history"      = @{ path = "tools/marionette-probe/downloads-history-probe.py"; args = "outdir" }
        "gallery"                = @{ path = "tools/marionette-probe/gallery-probe.py"; args = "outdir" }
        "tab_order"              = @{ path = "tools/marionette-probe/tab-order-probe.py"; args = "outdir" }
        "keyboard"               = @{ path = "tools/marionette-probe/keyboard-probe.py"; args = "outdir" }
        "tabs_churn"             = @{ path = "tools/marionette-probe/tabs-churn-probe.py"; args = "outdir" }
        "split_view"             = @{ path = "tools/marionette-probe/split-view-probe.py"; args = "dirs" }
        "sessionstore"           = @{ path = "tools/perf/stress/sessionstore_probe.py"; args = "none" }
        "containers_space"       = @{ path = "tools/perf/stress/containers_space_probe.py"; args = "none" }
        "containers_private"     = @{ path = "tools/perf/stress/containers_private_move_probe.py"; args = "none" }
        "native_nav"             = @{ path = "tools/perf/stress/native_nav_probe.py"; args = "none" }
        "native_windows"         = @{ path = "tools/perf/stress/native_windows_probe.py"; args = "none" }
        "permissions_store"      = @{ path = "tools/perf/stress/permissions_store_probe.py"; args = "none" }
        "permission_prompt"      = @{ path = "tools/perf/stress/permission_prompt_probe.py"; args = "none" }
        "webrtc"                 = @{ path = "tools/perf/stress/webrtc_permission_probe.py"; args = "none" }
        "metadata_restore"       = @{ path = "tools/perf/stress/metadata_restore_probe.py"; args = "none" }
        "metadata_owner"         = @{ path = "tools/perf/stress/metadata_owner_probe.py"; args = "none" }
        "page_source"            = @{ path = "tools/perf/stress/page_source_probe.py"; args = "none" }
        "certificate"            = @{ path = "tools/perf/stress/certificate_probe.py"; args = "none" }
        "http_auth"              = @{ path = "tools/perf/stress/http_auth_probe.py"; args = "none" }
        "media"                  = @{ path = "tools/perf/stress/media_player_probe.py"; args = "none" }
        "now_playing"            = @{ path = "tools/marionette-probe/now-playing-probe.py"; args = "none" }
        "media_card"             = @{ path = "tools/marionette-probe/media-card-probe.py"; args = "none" }
        "pip_player"             = @{ path = "tools/marionette-probe/pip-player-probe.py"; args = "none" }
        "webext"                 = @{ path = "tools/perf/stress/webext_probe.py"; args = "none" }
        "webext_prompt"          = @{ path = "tools/perf/stress/webext_prompt_probe.py"; args = "none" }
        "webext_ui"              = @{ path = "tools/perf/stress/webext_ui_probe.py"; args = "none" }
        "passkeys"               = @{ path = "tools/marionette-probe/passkeys-probe.py"; args = "outdir" }
        "devtools"               = @{ path = "tools/perf/stress/devtools_probe.py"; args = "none" }
        "first_load"             = @{ path = "tools/perf/stress/first_load_probe.py"; args = "none" }
        "settings_native"        = @{ path = "tools/marionette-probe/settings-native-probe.py"; args = "outdir" }
        "settings_restart"       = @{ path = "tools/marionette-probe/settings-restart-probe.py"; args = "outdir" }
        "settings_audit"         = @{ path = "tools/marionette-probe/settings-audit-probe.py"; args = "outdir" }
        "settings_parity"        = @{ path = "tools/marionette-probe/settings-parity-probe.py"; args = "outdir" }
        "blocker"                = @{ path = "tools/marionette-probe/blocker-probe.py"; args = "none" }
        "blocker_lifecycle"      = @{ path = "tools/marionette-probe/blocker-refresh-probe.py"; args = "none" }
        "superadblock"           = @{ path = "tools/marionette-probe/superadblock-probe.py"; args = "none" }
        "adblocktester"          = @{ path = "tools/marionette-probe/adblocktester-probe.py"; args = "none" }
        "shields"                = @{ path = "tools/marionette-probe/shields-probe.py"; args = "none" }
        "fingerprint"            = @{ path = "tools/marionette-probe/fingerprint-probe.py"; args = "none" }
        "material_zoom_home"     = @{ path = "tools/marionette-probe/material-zoom-home-probe.py"; args = "outdir" }
        "profiles_switch"        = @{ path = "tools/marionette-probe/profiles-switch-probe.py"; args = "outdir" }
        "search_theme"           = @{ path = "tools/marionette-probe/search-theme-probe.py"; args = "outdir" }
        "native_surfaces"        = @{ path = "tools/marionette-probe/native-surfaces-probe.py"; args = "dirs" }
        "owner_report"           = @{ path = "tools/marionette-probe/owner-report-probe.py"; args = "outdir" }
        "sidebar_shield"         = @{ path = "tools/marionette-probe/sidebar-shield-probe.py"; args = "outdir" }
        "sidebar_restart"        = @{ path = "tools/marionette-probe/sidebar-restart-probe.py"; args = "outdir" }
        "sidebar_card_head"      = @{ path = "tools/marionette-probe/sidebar-card-head-probe.py"; args = "none" }
        "surface_park"           = @{ path = "tools/marionette-probe/surface-park-probe.py"; args = "none" }
        "surface_registry"       = @{ path = "tools/marionette-probe/surface-registry-probe.py"; args = "none" }
        "notes"                  = @{ path = "tools/marionette-probe/notes-probe.py"; args = "dirs" }
        "theme"                  = @{ path = "tools/marionette-probe/theme-probe.py"; args = "outdir" }
        "version"                = @{ path = "tools/marionette-probe/version-probe.py"; args = "none" }
        "work_off"               = @{ path = "tools/marionette-probe/work-off-probe.py"; args = "dirs" }
        "tab_switch_seam"        = @{ path = "tools/marionette-probe/tab-switch-seam-probe.py"; args = "dirs" }
        "tab_reassert"           = @{ path = "tools/marionette-probe/tab-reassert-probe.py"; args = "outdir" }
        "popup_window"           = @{ path = "tools/marionette-probe/popup-window-probe.py"; args = "outdir" }
        "extension_entry"        = @{ path = "tools/marionette-probe/extension-entry-probe.py"; args = "outdir" }
        "sidebar_strip"          = @{ path = "tools/marionette-probe/sidebar-strip-probe.py"; args = "outdir" }
        "fullscreen"             = @{ path = "tools/marionette-probe/fullscreen-probe.py"; args = "none" }
        "reader_mode"            = @{ path = "tools/marionette-probe/reader-mode-probe.py"; args = "none" }
        "chrome_ext"             = @{ path = "tools/perf/stress/chrome_ext_probe.py"; args = "outdir" }
        "real_extensions"        = @{ path = "tools/perf/stress/real_extensions_probe.py"; args = "outdir" }
        "extension_bench"        = @{ path = "tools/perf/stress/extension_bench.py"; args = "outdir" }
        "corpus"                 = @{ path = "tools/perf/stress/extension_corpus_probe.py"; args = "outdir" }
    }
}

function Get-AstraProbeArguments {
    param(
        [Parameter(Mandatory)][string]$Mode,
        [Parameter(Mandatory)][string]$ProfileDir,
        [Parameter(Mandatory)][string]$EvidenceDir
    )
    switch ($Mode) {
        "dirs" { return @($ProfileDir, $EvidenceDir) }
        "outdir" { return @($EvidenceDir) }
        "none" { return @() }
        default { throw "full-suite: probe argument mode '$Mode' is not dirs, outdir or none" }
    }
}

function Get-AstraProbeInvocation {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$Mode,
        [Parameter(Mandatory)][string]$ProfileDir,
        [Parameter(Mandatory)][string]$EvidenceDir
    )
    # Python needs the script first; the modes only add its positional dirs.
    return @($Path) + @(Get-AstraProbeArguments -Mode $Mode -ProfileDir $ProfileDir -EvidenceDir $EvidenceDir)
}

function Get-AstraProbeOutcome {
    param(
        [AllowNull()][object]$ExitCode,
        [bool]$TimedOut = $false
    )
    if ($TimedOut) { return "TIMEOUT" }
    if ($null -eq $ExitCode) { return "NOEXIT" }
    switch ([int]$ExitCode) {
        0 { return "PASS" }
        2 { return "SKIP" }
        default { return "FAIL" }
    }
}

# A contract suite uses the same convention as a probe (tests/contract/run-all.mjs):
# 0 PASS, 2 SKIP when the environment cannot run it, anything else FAIL. The
# first SKIP line the suite printed is the reason; it is never read as a pass.
function Get-AstraContractOutcome {
    param(
        [AllowNull()][object]$ExitCode,
        [AllowNull()][string[]]$LogLines
    )
    if ($null -eq $ExitCode) { return @{ status = "NOEXIT"; reason = "exit code not captured" } }
    switch ([int]$ExitCode) {
        0 { return @{ status = "PASS"; reason = "" } }
        2 {
            $why = @($LogLines | Where-Object { $_ -match "SKIP" } | Select-Object -First 1)
            if (-not $why) { $why = "exit 2 (environment)" }
            return @{ status = "SKIP"; reason = [string]$why }
        }
        default { return @{ status = "FAIL"; reason = "exit $ExitCode" } }
    }
}

function Invoke-AstraProbeProcess {
    param(
        [Parameter(Mandatory)][string]$FilePath,
        [string[]]$ArgumentList = @(),
        [Parameter(Mandatory)][string]$StdOutPath,
        [Parameter(Mandatory)][string]$StdErrPath,
        [Parameter(Mandatory)][string]$RcPath,
        [Parameter(Mandatory)][string]$ScratchDir,
        [Parameter(Mandatory)][int]$TimeoutSeconds
    )
    $token = [guid]::NewGuid().ToString("N")
    $wrapper = Join-Path $ScratchDir "probe-$token.cmd"
    $command = '"' + $FilePath + '"'
    foreach ($argument in $ArgumentList) { $command += ' "' + $argument + '"' }
    $command += ' > "' + $StdOutPath + '" 2> "' + $StdErrPath + '"'
    $rcLine = '> "' + $RcPath + '" echo %ERRORLEVEL%'
    $body = New-Object System.Collections.Generic.List[string]
    $body.Add("@echo off")
    $body.Add($command)
    $body.Add($rcLine)
    [System.IO.File]::WriteAllLines($wrapper, $body, (New-Object System.Text.ASCIIEncoding))

    $proc = Start-Process -FilePath $env:ComSpec `
        -ArgumentList @('/d', '/c', ('"' + $wrapper + '"')) `
        -NoNewWindow -PassThru
    if (-not $proc.WaitForExit($TimeoutSeconds * 1000)) {
        & taskkill.exe /PID $proc.Id /T /F *> $null
        $null = $proc.WaitForExit(10000)
        return [pscustomobject]@{ TimedOut = $true; ExitCode = $null }
    }

    $exitCode = $null
    if (Test-Path -LiteralPath $RcPath) {
        $text = Get-Content -LiteralPath $RcPath -Raw -ErrorAction SilentlyContinue
        if ($null -ne $text) {
            $parsed = 0
            if ([int]::TryParse($text.Trim(), [ref]$parsed)) { $exitCode = $parsed }
        }
    }
    return [pscustomobject]@{ TimedOut = $false; ExitCode = $exitCode }
}

# full-suite-selftest.ps1 dot-sources this file for the functions above.
if ($MyInvocation.InvocationName -eq '.') { return }

# --- arguments (accept PowerShell and `--kebab-case` spellings) --------------
$SkipBuild = $false
$SkipLive = $false
$SkipPerf = $false
$Build = $false
$Timeout = 420
$Out = $null
$index = 0
while ($index -lt $args.Count) {
    $arg = [string]$args[$index]
    switch -Regex ($arg.ToLowerInvariant()) {
        '^(-{1,2})(skip-build|skipbuild)$' { $SkipBuild = $true; break }
        '^(-{1,2})(skip-live|skiplive)$' { $SkipLive = $true; break }
        '^(-{1,2})(skip-perf|skipperf)$' { $SkipPerf = $true; break }
        '^(-{1,2})(build)$' { $Build = $true; break }
        '^(-{1,2})(help|h|\?)$' {
            Write-Host "tools/perf/full-suite.ps1 [--skip-build] [--skip-live] [--skip-perf]"
            Write-Host "                            [-build] [-timeout <s>] [-out <dir>]"
            Write-Host ""
            Write-Host "  --skip-live   contracts + UI checks + lint/state only (no browser)"
            Write-Host "  --build       run the UI bundles and the engine build first"
            Write-Host "  -timeout <s>  per-probe timeout (default 420)"
            Write-Host "  -out <dir>    results directory (default out/full-suite-<stamp>)"
            exit 0
        }
        '^(-{1,2})(out|results)(=(.+))?$' {
            if ($arg -match '=(.+)$') {
                $Out = $Matches[1]
            } else {
                $index += 1
                if ($index -ge $args.Count) { Write-Error "-Out needs a path"; exit 2 }
                $Out = [string]$args[$index]
            }
            break
        }
        '^(-{1,2})(timeout)(=(.+))?$' {
            if ($arg -match '=(.+)$') {
                $Timeout = [int]$Matches[1]
            } else {
                $index += 1
                if ($index -ge $args.Count) { Write-Error "-Timeout needs seconds"; exit 2 }
                $Timeout = [int]$args[$index]
            }
            break
        }
        default {
            Write-Error "full-suite: unknown argument $arg"
            exit 2
        }
    }
    $index += 1
}

$Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $Root

$Stamp = (Get-Date).ToUniversalTime().ToString("yyyyMMddTHHmmssZ")
if (-not $Out -and $env:ASTRA_SUITE_OUT) { $Out = $env:ASTRA_SUITE_OUT }
if (-not $Out) { $Out = Join-Path $Root "out/full-suite-$Stamp" }
if (-not [System.IO.Path]::IsPathRooted($Out)) { $Out = Join-Path $Root $Out }
New-Item -ItemType Directory -Force -Path $Out | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Out "tmp") | Out-Null
Write-Host "results: $Out"

# --- build resolution (same rules as tools/perf/stress/astra_env.py) --------
$IsWindowsHost = $true
if ($PSVersionTable.PSVersion.Major -ge 6) {
    $IsWindowsHost = $IsWindows
}
$DefaultObjdir = if ($IsWindowsHost) { "obj-astra-windows" } else { "obj-astra-linux" }
$Objdir = if ($env:ASTRA_OBJDIR) { $env:ASTRA_OBJDIR } else { $DefaultObjdir }
$Engine = if ($env:ASTRA_ENGINE) { $env:ASTRA_ENGINE } else { Join-Path $Root "engine/$Objdir" }
$BinaryName = if ($IsWindowsHost) { "firefox.exe" } else { "firefox" }
$Binary = if ($env:ASTRA_BINARY) { $env:ASTRA_BINARY } else { Join-Path $Engine "dist/bin/$BinaryName" }
$DriverName = if ($IsWindowsHost) { "geckodriver.exe" } else { "geckodriver" }
$Driver = if ($env:ASTRA_GECKODRIVER) { $env:ASTRA_GECKODRIVER } else { Join-Path $Engine "dist/host/bin/$DriverName" }

$Reason = $null
if (-not (Test-Path -PathType Leaf $Binary)) {
    $Reason = "browser binary not found: $Binary"
}
if (-not (Test-Path -PathType Container $Engine)) {
    Write-Host "WARN: engine objdir not found: $Engine"
}
$env:ASTRA_ENGINE = $Engine
$env:ASTRA_BINARY = $Binary
$env:ASTRA_GECKODRIVER = $Driver
$env:ASTRA_METADATA_AUTODETECT = "1"
# Firefox 160's Marionette chrome context requires this on the browser process;
# the suite exports it once for every probe and contract check it launches.
$env:MOZ_REMOTE_ALLOW_SYSTEM_ACCESS = "1"
$env:TMP = Join-Path $Out "tmp"
$env:TEMP = $env:TMP

Write-Host "engine: $Engine"
Write-Host "binary: $Binary"
if ($Reason) { Write-Host "WARN: $Reason" } else { Write-Host "driver: $Driver" }

# --- python -----------------------------------------------------------------
$Python = $null
foreach ($candidate in @(
        (Join-Path $Root ".venv/Scripts/python.exe"),
        (Join-Path $Root ".venv/bin/python")
    )) {
    if (Test-Path $candidate) { $Python = $candidate; break }
}
if (-not $Python) {
    $found = Get-Command python -ErrorAction SilentlyContinue
    if (-not $found) { $found = Get-Command python3 -ErrorAction SilentlyContinue }
    if ($found) { $Python = $found.Source }
}
if (-not $Python) { Write-Host "WARN: no python; live probes and state-check will SKIP" }

$Fail = 0
$Skip = 0
$Pass = 0
$Results = New-Object System.Collections.ArrayList
function Add-Result([string]$Kind, [string]$Name, [string]$Status, [string]$Detail, [double]$Seconds) {
    $null = $Results.Add([pscustomobject]@{
            kind = $Kind; name = $Name; status = $Status; detail = $Detail; seconds = $Seconds
        })
}

# --- build (opt-in) ---------------------------------------------------------
if ($Build) {
    Write-Host "== build: UI bundles + overlay + engine"
    Push-Location (Join-Path $Root "ui")
    & bun run --filter @astra/shell-hello build
    $rc = $LASTEXITCODE
    if ($rc -eq 0) { & bun run --filter @astra/frame build:chrome; $rc = $LASTEXITCODE }
    Pop-Location
    if ($rc -ne 0) { Write-Host "FAIL ui build"; exit 1 }
    Push-Location (Join-Path $Root "forge/astra-forge")
    & cargo run -q -- overlay
    $rc = $LASTEXITCODE
    # Never without --jobs 2: the libxul link peaks near 10 GB and this machine
    # has 31 GB, so the default job count OOMs the desktop (BUILD_TIMES.md).
    if ($rc -eq 0) { & cargo run -q -- build --os windows --faster --jobs 2; $rc = $LASTEXITCODE }
    Pop-Location
    if ($rc -ne 0) { Write-Host "FAIL engine build"; exit 1 }
} elseif ($SkipBuild) {
    Write-Host "== build: skipped (--skip-build)"
}

# --- contracts --------------------------------------------------------------
echo "== contracts"
# The suite list comes from run-all.mjs, which globs the directory. There is no
# second list to drift: a suite that exists is discovered. This runner still
# owns the per-suite log and result row.
$Node = Get-Command node -ErrorAction SilentlyContinue
if (-not $Node) {
    Write-Host "FAIL node not found: the contract gate cannot run"
    exit 1
}
$Contracts = @(
    & node (Join-Path $Root "tests/contract/run-all.mjs") --list |
        Where-Object { $_ }
)
if ($Contracts.Count -eq 0) {
    Write-Host "FAIL no contract suites discovered by tests/contract/run-all.mjs"
    $Fail += 1
}
foreach ($name in $Contracts) {
    $path = Join-Path $Root "tests/contract/$name.mjs"
    $log = Join-Path $Out "contract-$name.log"
    if (-not (Test-Path $path)) {
        Write-Host "FAIL contract suite missing: $name"
        $Fail += 1
        Add-Result "contract" $name "FAIL" "file missing" 0
        continue
    }
    $started = Get-Date
    & node $path *> $log
    $rc = $LASTEXITCODE
    $seconds = [math]::Round(((Get-Date) - $started).TotalSeconds, 1)
    $logLines = @(Get-Content -LiteralPath $log -ErrorAction SilentlyContinue)
    $outcome = Get-AstraContractOutcome -ExitCode $rc -LogLines $logLines
    switch ($outcome.status) {
        "PASS" {
            Write-Host "PASS $name"
            $Pass += 1
            Add-Result "contract" $name "PASS" "" $seconds
        }
        "SKIP" {
            Write-Host "SKIP $name ($($outcome.reason); $log)"
            $Skip += 1
            Add-Result "contract" $name "SKIP" $outcome.reason $seconds
        }
        default {
            Write-Host "FAIL $name (see $log)"
            $Fail += 1
            Add-Result "contract" $name "FAIL" $outcome.reason $seconds
        }
    }
}

# --- UI checks --------------------------------------------------------------
echo "== UI checks"
$Bun = Get-Command bun -ErrorAction SilentlyContinue
if (-not $Bun) {
    Write-Host "SKIP bun check (bun not installed)"
    $Skip += 1
    Add-Result "ui" "frame-check" "SKIP" "bun not installed" 0
} else {
    $started = Get-Date
    Push-Location (Join-Path $Root "ui")
    & bun run --filter @astra/frame check *> (Join-Path $Out "frame-check.log")
    $rc = $LASTEXITCODE
    Pop-Location
    $seconds = [math]::Round(((Get-Date) - $started).TotalSeconds, 1)
    if ($rc -eq 0) {
        Write-Host "PASS frame check"
        $Pass += 1
        Add-Result "ui" "frame-check" "PASS" "" $seconds
    } else {
        Write-Host "FAIL frame check (see $Out/frame-check.log)"
        $Fail += 1
        Add-Result "ui" "frame-check" "FAIL" "exit $rc" $seconds
    }
}
$shellLog = Join-Path $Out "shell-unit.log"
$started = Get-Date
& node --test (Join-Path $Root "ui/shell/src") *> $shellLog
$rc = $LASTEXITCODE
$seconds = [math]::Round(((Get-Date) - $started).TotalSeconds, 1)
if ($rc -eq 0) {
    Write-Host "PASS shell unit"
    $Pass += 1
    Add-Result "ui" "shell-unit" "PASS" "" $seconds
} else {
    Write-Host "FAIL shell unit (see $shellLog)"
    $Fail += 1
    Add-Result "ui" "shell-unit" "FAIL" "exit $rc" $seconds
}

# --- live probes ------------------------------------------------------------
if ($SkipLive) {
    Write-Host "== live probes: skipped (--skip-live)"
} elseif (-not $Python) {
    Write-Host "SKIP live probes (no python interpreter)"
    $Skip += 1
    Add-Result "probe" "all" "SKIP" "no python interpreter" 0
} else {
    Write-Host "== live probes ($Timeout s each, one at a time)"
    # Registered probes are the ones the sweep showed meaningful on Windows.
    # Stale expectations (search engine, .sidebar-edge, 240 px geometry,
    # ffmpeg fixtures) are in out/audit/findings/probes.md; register one again
    # only after it is repaired.
    $Probes = Get-AstraProbeRegistry
    $ProfileRoot = Join-Path $Out "profiles"
    $EvidenceRoot = Join-Path $Out "evidence"
    foreach ($name in $Probes.Keys) {
        $entry = $Probes[$name]
        $relative = $entry.path
        $path = Join-Path $Root $relative
        if (-not (Test-Path $path)) {
            Write-Host "FAIL $name (probe script missing: $relative)"
            $Fail += 1
            Add-Result "probe" $name "FAIL" "script missing: $relative" 0
            continue
        }
        if ($Reason) {
            Write-Host "SKIP $name ($Reason)"
            $Skip += 1
            Add-Result "probe" $name "SKIP" $Reason 0
            continue
        }
        $stdout = Join-Path $Out "probe-$name.json"
        $stderr = Join-Path $Out "probe-$name.err"
        $rcFile = Join-Path $Out "probe-$name.rc"
        $profileDir = Join-Path $ProfileRoot $name
        if (Test-Path -LiteralPath $profileDir) { Remove-Item -LiteralPath $profileDir -Recurse -Force }
        New-Item -ItemType Directory -Force -Path $profileDir | Out-Null
        $evidenceDir = Join-Path $EvidenceRoot $name
        New-Item -ItemType Directory -Force -Path $evidenceDir | Out-Null
        if (Test-Path -LiteralPath $rcFile) { Remove-Item -LiteralPath $rcFile -Force }
        $probeArgs = @(Get-AstraProbeInvocation -Path $path -Mode $entry.args -ProfileDir $profileDir -EvidenceDir $evidenceDir)
        $started = Get-Date
        $run = Invoke-AstraProbeProcess -FilePath $Python -ArgumentList $probeArgs `
            -StdOutPath $stdout -StdErrPath $stderr -RcPath $rcFile `
            -ScratchDir (Join-Path $Out "tmp") -TimeoutSeconds $Timeout
        $seconds = [math]::Round(((Get-Date) - $started).TotalSeconds, 1)
        switch (Get-AstraProbeOutcome -ExitCode $run.ExitCode -TimedOut $run.TimedOut) {
            "PASS" {
                Write-Host "PASS $name ($seconds s)"
                $Pass += 1
                Add-Result "probe" $name "PASS" "" $seconds
            }
            "SKIP" {
                $why = ""
                if (Test-Path $stderr) {
                    $why = (Get-Content $stderr -TotalCount 3 | Where-Object { $_ -match "SKIP" } | Select-Object -First 1)
                }
                if (-not $why) { $why = "exit 2 (environment)" }
                Write-Host "SKIP $name ($why; $seconds s)"
                $Skip += 1
                Add-Result "probe" $name "SKIP" $why $seconds
            }
            "TIMEOUT" {
                Write-Host "FAIL $name (timeout ${Timeout}s; $stderr)"
                $Fail += 1
                Add-Result "probe" $name "FAIL" "timeout ${Timeout}s" $seconds
            }
            "NOEXIT" {
                Write-Host "FAIL $name (exit code not captured; $rcFile)"
                $Fail += 1
                Add-Result "probe" $name "FAIL" "exit code not captured" $seconds
            }
            default {
                $rc = $run.ExitCode
                Write-Host "FAIL $name (rc=$rc, $seconds s; $stdout)"
                $Fail += 1
                Add-Result "probe" $name "FAIL" "exit $rc" $seconds
            }
        }
    }
}

# --- benches ----------------------------------------------------------------
if ($SkipPerf -or $SkipLive) {
    if ($SkipLive) { Write-Host "== performance benches: skipped (--skip-live)" }
    else { Write-Host "== performance benches: skipped (--skip-perf)" }
} elseif ($Python) {
    Write-Host "== performance benches"
    & $Python (Join-Path $Root "tools/perf/run_all.py") --runs 1 --out (Join-Path $Root "out/perf-full-suite") *> (Join-Path $Out "perf.log")
    if ($LASTEXITCODE -ne 0) { Write-Host "WARN performance benches reported a failure (see $Out/perf.log)" }
} else {
    Write-Host "SKIP performance benches (no python)"
    $Skip += 1
}

# --- lint/state -------------------------------------------------------------
echo "== lint/state"
if ($Python) {
    & $Python (Join-Path $Root "tools/state-check.py")
    if ($LASTEXITCODE -ne 0) { $Fail += 1 }
} else {
    Write-Host "SKIP state-check (no python)"
    $Skip += 1
}
$brandLint = Join-Path $Root "tools/brand-lint.sh"
$Bash = Get-Command bash -ErrorAction SilentlyContinue
if ($Bash -and (Test-Path $brandLint)) {
    & bash $brandLint
    if ($LASTEXITCODE -ne 0) { $Fail += 1 }
} else {
    Write-Host "SKIP brand-lint (bash or script not available)"
    $Skip += 1
}

# --- summary ----------------------------------------------------------------
$Summary = @(
    "full-suite (windows) $Stamp",
    "engine: $Engine",
    "binary: $Binary",
    "pass: $Pass  fail: $Fail  skip: $Skip",
    ""
)
foreach ($kind in @("contract", "ui", "probe")) {
    foreach ($row in $Results) {
        if ($row.kind -eq $kind) {
            $line = "{0,-6} {1,-8} {2}" -f $row.status, $row.kind, $row.name
            if ($row.detail) { $line += " - " + $row.detail }
            $Summary += $line
        }
    }
}
$Summary | Set-Content -Path (Join-Path $Out "summary.txt") -Encoding UTF8
$Results | ConvertTo-Json -Depth 4 | Set-Content -Path (Join-Path $Out "results.json") -Encoding UTF8

if ($Fail -ne 0) {
    Write-Host "FULL SUITE: FAIL ($Fail failed, $Skip skipped; results in $Out)"
    exit 1
}
Write-Host "FULL SUITE: PASS ($Skip skipped by environment; results in $Out)"
exit 0

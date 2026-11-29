#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Self-test for the full-suite probe runner (tools/perf/full-suite.ps1).

.DESCRIPTION
  Covers the two harness defects that made the serial suite disagree with
  isolated runs and read every probe as FAIL:

    #37  Start-Process -PassThru .ExitCode is $null on Windows PowerShell 5.1,
         so 0/1/2 must map to PASS/FAIL/SKIP without ever reading .ExitCode.
    #38  notes, tab_switch_seam and work_off require positional
         [profile] [outdir]; the runner must supply them, and must keep the
         arguments each registered probe documents.

  Runs four dummy probes (exit 0, 1, 2, sleep past a short timeout), asserts
  the mapping, then audits the registry in full-suite.ps1 and full-suite.sh
  against each probe's own argv handling. No browser, no suite, no build.

  Exit 0 all checks pass, 1 a check failed, 2 cannot run here (no python).
#>
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $Root
. (Join-Path $PSScriptRoot "full-suite.ps1")

$Failures = 0
function Check {
    param([string]$Name, [bool]$Condition, [string]$Detail = "")
    if ($Condition) {
        Write-Host "PASS $Name"
    } else {
        Write-Host "FAIL $Name :: $Detail"
        $script:Failures += 1
    }
}

$Python = $null
foreach ($candidate in @((Join-Path $Root ".venv/Scripts/python.exe"), (Join-Path $Root ".venv/bin/python"))) {
    if (Test-Path $candidate) { $Python = $candidate; break }
}
if (-not $Python) {
    $found = Get-Command python -ErrorAction SilentlyContinue
    if (-not $found) { $found = Get-Command python3 -ErrorAction SilentlyContinue }
    if ($found) { $Python = $found.Source }
}
if (-not $Python) {
    Write-Host "SKIP full-suite self-test: no python interpreter for the dummy probes"
    exit 2
}

$Scratch = Join-Path ([System.IO.Path]::GetTempPath()) ("astra-suite-selftest-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $Scratch | Out-Null
try {
    $dummies = [ordered]@{
        "exit0" = "raise SystemExit(0)"
        "exit1" = "raise SystemExit(1)"
        "exit2" = "raise SystemExit(2)"
        "sleep" = "import time`ntime.sleep(60)"
    }
    foreach ($name in $dummies.Keys) {
        Set-Content -LiteralPath (Join-Path $Scratch "$name.py") -Value $dummies[$name] -Encoding ASCII
    }

    function Invoke-Dummy {
        param([string]$Name, [int]$TimeoutSeconds = 20)
        Invoke-AstraProbeProcess -FilePath $Python `
            -ArgumentList @((Join-Path $Scratch "$Name.py")) `
            -StdOutPath (Join-Path $Scratch "$Name.out") `
            -StdErrPath (Join-Path $Scratch "$Name.err") `
            -RcPath (Join-Path $Scratch "$Name.rc") `
            -ScratchDir $Scratch -TimeoutSeconds $TimeoutSeconds
    }

    $run0 = Invoke-Dummy "exit0"
    Check "exit 0 is captured as 0" ($run0.ExitCode -eq 0) "ExitCode=$($run0.ExitCode)"
    Check "exit 0 maps to PASS" ((Get-AstraProbeOutcome -ExitCode $run0.ExitCode -TimedOut $run0.TimedOut) -eq "PASS")

    $run1 = Invoke-Dummy "exit1"
    Check "exit 1 is captured as 1" ($run1.ExitCode -eq 1) "ExitCode=$($run1.ExitCode)"
    Check "exit 1 maps to FAIL" ((Get-AstraProbeOutcome -ExitCode $run1.ExitCode -TimedOut $run1.TimedOut) -eq "FAIL")

    $run2 = Invoke-Dummy "exit2"
    Check "exit 2 is captured as 2" ($run2.ExitCode -eq 2) "ExitCode=$($run2.ExitCode)"
    Check "exit 2 maps to SKIP" ((Get-AstraProbeOutcome -ExitCode $run2.ExitCode -TimedOut $run2.TimedOut) -eq "SKIP")

    $spaced = Join-Path $Scratch "space dir"
    New-Item -ItemType Directory -Force -Path $spaced | Out-Null
    Copy-Item -LiteralPath (Join-Path $Scratch "exit2.py") -Destination (Join-Path $spaced "exit2.py")
    $runSpaced = Invoke-AstraProbeProcess -FilePath $Python `
        -ArgumentList @((Join-Path $spaced "exit2.py")) `
        -StdOutPath (Join-Path $spaced "out.txt") `
        -StdErrPath (Join-Path $spaced "err.txt") `
        -RcPath (Join-Path $spaced "rc.txt") `
        -ScratchDir $spaced -TimeoutSeconds 20
    Check "a path with spaces keeps its exit code" ($runSpaced.ExitCode -eq 2) "ExitCode=$($runSpaced.ExitCode)"

    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $runSleep = Invoke-Dummy "sleep" 3
    $clock.Stop()
    Check "a probe past its timeout is reported timed out" ($runSleep.TimedOut -eq $true) "TimedOut=$($runSleep.TimedOut)"
    Check "a timed-out probe maps to TIMEOUT" ((Get-AstraProbeOutcome -ExitCode $runSleep.ExitCode -TimedOut $runSleep.TimedOut) -eq "TIMEOUT")
    Check "a timed-out probe is killed, not waited out" ($clock.Elapsed.TotalSeconds -lt 20) "elapsed=$([math]::Round($clock.Elapsed.TotalSeconds,1))s"
    Check "an uncaptured exit code never maps to PASS" ((Get-AstraProbeOutcome -ExitCode $null -TimedOut $false) -eq "NOEXIT")

    $profileDir = Join-Path $Scratch "profile"
    $evidenceDir = Join-Path $Scratch "evidence"
    $dirs = @(Get-AstraProbeArguments -Mode "dirs" -ProfileDir $profileDir -EvidenceDir $evidenceDir)
    Check "dirs mode passes [profile] [outdir] in that order" ($dirs.Count -eq 2 -and $dirs[0] -eq $profileDir -and $dirs[1] -eq $evidenceDir) ($dirs -join ",")
    $out = @(Get-AstraProbeArguments -Mode "outdir" -ProfileDir $profileDir -EvidenceDir $evidenceDir)
    Check "outdir mode passes exactly the evidence dir" ($out.Count -eq 1 -and $out[0] -eq $evidenceDir) ($out -join ",")
    $none = @(Get-AstraProbeArguments -Mode "none" -ProfileDir $profileDir -EvidenceDir $evidenceDir)
    Check "none mode passes no arguments" ($none.Count -eq 0) ($none -join ",")
    $scriptPath = Join-Path $Scratch "exit0.py"
    $invoked = @(Get-AstraProbeInvocation -Path $scriptPath -Mode "dirs" -ProfileDir $profileDir -EvidenceDir $evidenceDir)
    Check "the invocation starts with the probe script" ($invoked.Count -eq 3 -and $invoked[0] -eq $scriptPath -and $invoked[1] -eq $profileDir -and $invoked[2] -eq $evidenceDir) ($invoked -join ",")
    $threw = $false
    try { $null = Get-AstraProbeArguments -Mode "bogus" -ProfileDir $profileDir -EvidenceDir $evidenceDir } catch { $threw = $true }
    Check "an unknown argument mode is rejected" $threw

    $contractPass = Get-AstraContractOutcome -ExitCode 0 -LogLines @("all good")
    Check "a contract suite that exits 0 is a PASS" ($contractPass.status -eq "PASS") $contractPass.status
    $contractSkip = Get-AstraContractOutcome -ExitCode 2 -LogLines @("noise", "SKIP sidecar spike: the stdio spike binary is a Linux verifier")
    Check "a contract suite that exits 2 is a SKIP" ($contractSkip.status -eq "SKIP") $contractSkip.status
    Check "a contract SKIP carries the suite's own reason" ($contractSkip.reason -match "SKIP sidecar spike") $contractSkip.reason
    $contractBare = Get-AstraContractOutcome -ExitCode 2 -LogLines @("")
    Check "a contract SKIP without a reason still names the environment" ($contractBare.reason -eq "exit 2 (environment)") $contractBare.reason
    $contractFail = Get-AstraContractOutcome -ExitCode 1 -LogLines @("boom")
    Check "a contract suite that exits 1 is a FAIL" ($contractFail.status -eq "FAIL") $contractFail.status
    Check "an uncaptured contract exit code never maps to PASS" ((Get-AstraContractOutcome -ExitCode $null -LogLines @()).status -eq "NOEXIT")

    $registry = Get-AstraProbeRegistry
    Check "the probe registry is not empty" ($registry.Count -gt 0) "count=$($registry.Count)"
    $badMode = @()
    $missing = @()
    $argContract = @()
    foreach ($name in $registry.Keys) {
        $entry = $registry[$name]
        if ($entry.args -notin @("dirs", "outdir", "none")) { $badMode += $name }
        $probePath = Join-Path $Root $entry.path
        if (-not (Test-Path -LiteralPath $probePath)) { $missing += "$name=$($entry.path)"; continue }
        $source = Get-Content -LiteralPath $probePath -Raw
        $readsSecond = $source -match 'sys\.argv\[2\]'
        $requiresTwo = $source -match 'sys\.argv\[1\]\s*,\s*sys\.argv\[2\]'
        if (($readsSecond -or $requiresTwo) -and $entry.args -ne "dirs") {
            $argContract += "$name documents [profile] [outdir] but the runner passes $($entry.args)"
        }
        if ($requiresTwo -and $entry.args -ne "dirs") {
            $argContract += "$name unpacks sys.argv[1], sys.argv[2] unguarded"
        }
        $unguarded = @(($source -split "`r?`n") | Where-Object {
                $_ -match 'sys\.argv\[1\]' -and $_ -notmatch 'len\(sys\.argv\)'
            })
        if ($unguarded.Count -gt 0 -and $entry.args -notin @("dirs", "outdir")) {
            $argContract += "$name indexes sys.argv[1] without a length guard but the runner passes $($entry.args)"
        }
    }
    Check "every registered probe has a valid argument mode" ($badMode.Count -eq 0) ($badMode -join ",")
    Check "every registered probe exists on disk" ($missing.Count -eq 0) ($missing -join "; ")
    Check "every probe that reads [profile] [outdir] is invoked with dirs" ($argContract.Count -eq 0) ($argContract -join "; ")
    $requiredDirs = @("notes", "tab_switch_seam", "work_off")
    $notDirs = @($requiredDirs | Where-Object { $registry[$_].args -ne "dirs" })
    Check "notes, tab_switch_seam and work_off get profile and outdir" ($notDirs.Count -eq 0) ($notDirs -join ",")

    $shellRunner = Join-Path $PSScriptRoot "full-suite.sh"
    $shellModes = @{}
    foreach ($line in Get-Content -LiteralPath $shellRunner) {
        $match = [regex]::Match($line, '^\s*"([a-z0-9_]+):([^:"]+):([a-z]+)"\s*$')
        if ($match.Success) { $shellModes[$match.Groups[1].Value] = $match.Groups[3].Value }
    }
    Check "the Linux runner registers probes with argument modes" ($shellModes.Count -gt 0) "count=$($shellModes.Count)"
    $skew = @()
    foreach ($name in $registry.Keys) {
        if (-not $shellModes.ContainsKey($name)) { $skew += "missing in full-suite.sh: $name"; continue }
        if ($shellModes[$name] -ne $registry[$name].args) {
            $skew += "$name ps1=$($registry[$name].args) sh=$($shellModes[$name])"
        }
    }
    Check "both runners agree on every probe argument mode" ($skew.Count -eq 0) ($skew -join "; ")
    $unknownShell = @($shellModes.Keys | Where-Object { $shellModes[$_] -notin @("dirs", "outdir", "none") })
    Check "every Linux probe argument mode is valid" ($unknownShell.Count -eq 0) ($unknownShell -join ",")

    $shellContract = @()
    foreach ($line in Get-Content -LiteralPath $shellRunner) {
        $match = [regex]::Match($line, '^\s*"[a-z0-9_]+:([^:"]+):([a-z]+)"\s*$')
        if (-not $match.Success) { continue }
        $probePath = Join-Path $Root $match.Groups[1].Value
        $mode = $match.Groups[2].Value
        if (-not (Test-Path -LiteralPath $probePath)) {
            $shellContract += "missing probe $($match.Groups[1].Value)"
            continue
        }
        $source = Get-Content -LiteralPath $probePath -Raw
        if ($source -match 'sys\.argv\[2\]' -and $mode -ne "dirs") {
            $shellContract += "$($match.Groups[1].Value) reads sys.argv[2] but mode is $mode"
        }
        $unguarded = @(($source -split "`r?`n") | Where-Object {
                $_ -match 'sys\.argv\[1\]' -and $_ -notmatch 'len\(sys\.argv\)'
            })
        if ($unguarded.Count -gt 0 -and $mode -notin @("dirs", "outdir")) {
            $shellContract += "$($match.Groups[1].Value) indexes sys.argv[1] unguarded but mode is $mode"
        }
    }
    Check "every Linux probe argument mode matches its probe" ($shellContract.Count -eq 0) ($shellContract -join "; ")

    # A probe the suite never registers is not covered by the gate at all; the
    # sidebar restart proof sat unregistered for exactly that reason.
    Check "sidebar_restart is registered in the Windows runner" ($registry.Contains("sidebar_restart")) "missing"
    Check "sidebar_restart is registered in the Linux runner" ($shellModes.ContainsKey("sidebar_restart")) "missing"

    # The chrome context needs this on the browser process; one export covers
    # every probe instead of a per-probe copy that drifts.
    $windowsRunner = Get-Content -LiteralPath (Join-Path $PSScriptRoot "full-suite.ps1") -Raw
    $linuxRunner = Get-Content -LiteralPath $shellRunner -Raw
    $envModule = Get-Content -LiteralPath (Join-Path $Root "tools/perf/stress/astra_env.py") -Raw
    Check "the Windows runner exports MOZ_REMOTE_ALLOW_SYSTEM_ACCESS" `
        ($windowsRunner -match '\$env:MOZ_REMOTE_ALLOW_SYSTEM_ACCESS\s*=\s*"1"') "missing"
    Check "the Linux runner exports MOZ_REMOTE_ALLOW_SYSTEM_ACCESS" `
        ($linuxRunner -match 'export MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1') "missing"
    Check "astra_env exports MOZ_REMOTE_ALLOW_SYSTEM_ACCESS by default" `
        ($envModule -match 'os\.environ\.setdefault\("MOZ_REMOTE_ALLOW_SYSTEM_ACCESS", "1"\)') "missing"
}
finally {
    Remove-Item -LiteralPath $Scratch -Recurse -Force -ErrorAction SilentlyContinue
}

if ($Failures -ne 0) {
    Write-Host "FULL-SUITE SELF-TEST: FAIL ($Failures failed)"
    exit 1
}
Write-Host "FULL-SUITE SELF-TEST: PASS"
exit 0

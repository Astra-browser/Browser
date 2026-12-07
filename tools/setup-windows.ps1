# Astra one-command setup for Windows 10/11 x64.
# Invoked by ../../setup.sh from Git Bash, or directly:
#   powershell -ExecutionPolicy Bypass -File tools/setup-windows.ps1
#
# It checks/installs prerequisites, links an existing Firefox source tree when
# asked, builds the UI + overlay + Windows engine, and packages the portable
# zip plus the per-user setup.exe. Generated engine files are never committed.
[CmdletBinding()]
param(
    [string]$EngineSource = $env:ASTRA_ENGINE_SOURCE,
    [string]$ObjDir = $env:ASTRA_OBJDIR,
    [string]$Jobs = $(if ($env:JOBS) { $env:JOBS } else { '2' }),
    [switch]$DryRun,
    [switch]$SkipUi,
    [switch]$SkipBuild,
    [switch]$SkipPackage,
    [switch]$SkipInstaller,
    [switch]$Faster,
    [switch]$Check
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root 'out'
$setupDir = Join-Path $out 'setup'
New-Item -ItemType Directory -Force -Path $setupDir | Out-Null
$log = Join-Path $setupDir ("setup-windows-" + (Get-Date -Format 'yyyyMMdd-HHmmss') + ".log")

$script:runStart = Get-Date
$script:phaseOrder = New-Object System.Collections.ArrayList
$script:phaseState = @{}
$script:timingsPath = Join-Path $setupDir 'timings.json'
$script:history = @{}
if (Test-Path $script:timingsPath) {
    try {
        $loaded = Get-Content $script:timingsPath -Raw | ConvertFrom-Json
        foreach ($property in $loaded.PSObject.Properties) {
            $seconds = [double]$property.Value
            if ($seconds -gt 0) { $script:history[$property.Name] = $seconds }
        }
    } catch {
        Write-Host "setup: ignoring unreadable $($script:timingsPath)"
    }
}

function Write-Log([string]$text) {
    $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $text
    Write-Host $line
    Add-Content -Path $log -Value $line
}
function Format-Span([TimeSpan]$span) {
    if ($span.TotalHours -ge 1) {
        return ('{0}h {1:00}m' -f [int][math]::Floor($span.TotalHours), $span.Minutes)
    }
    if ($span.TotalMinutes -ge 1) {
        return ('{0}m {1:00}s' -f [int][math]::Floor($span.TotalMinutes), $span.Seconds)
    }
    return ('{0}s' -f [int][math]::Round($span.TotalSeconds))
}
function Save-Timings {
    try {
        $script:history | ConvertTo-Json | Set-Content -Path $script:timingsPath -Encoding UTF8
    } catch {
        Write-Host "setup: could not write timings to $($script:timingsPath)"
    }
}
function Add-Phase([string]$name, [double]$baselineMinutes) {
    if ($script:phaseState.ContainsKey($name)) { return }
    $minutes = $baselineMinutes
    if ($script:history.ContainsKey($name) -and $script:history[$name] -gt 0) {
        $minutes = $script:history[$name] / 60.0
    }
    $script:phaseState[$name] = [pscustomobject]@{
        Name = $name
        Baseline = $minutes
        Actual = $null
        Started = $null
    }
    [void]$script:phaseOrder.Add($name)
}
function Start-Phase([string]$name) {
    if (-not $script:phaseState.ContainsKey($name)) { Add-Phase $name 0.5 }
    $phase = $script:phaseState[$name]
    $phase.Started = Get-Date
    $remaining = 0.0
    $done = 0
    foreach ($item in $script:phaseOrder) {
        $current = $script:phaseState[$item]
        if ($null -ne $current.Actual) { $done++ } else { $remaining += $current.Baseline }
    }
    $index = $done + 1
    Write-Log ''
    Write-Log ("[{0}/{1}] {2}" -f $index, $script:phaseOrder.Count, $name)
    Write-Log ("      elapsed {0} | about {1} left" -f `
        (Format-Span ((Get-Date) - $script:runStart)), `
        (Format-Span ([TimeSpan]::FromMinutes($remaining))))
}
function Skip-Phase([string]$name) {
    if (-not $script:phaseState.ContainsKey($name)) { return }
    $phase = $script:phaseState[$name]
    if ($null -eq $phase.Actual) { $phase.Actual = 0 }
}
function Complete-Phase([string]$name) {
    if (-not $script:phaseState.ContainsKey($name)) { return }
    $phase = $script:phaseState[$name]
    if ($null -eq $phase.Started) { return }
    $phase.Actual = ((Get-Date) - $phase.Started).TotalSeconds
    $script:history[$name] = [math]::Round($phase.Actual, 1)
    Save-Timings
    Write-Log ("      done in {0}" -f (Format-Span ([TimeSpan]::FromSeconds($phase.Actual))))
}
function Step([string]$text) { Write-Log ''; Write-Log "== $text" }
function Fail([string]$text) {
    Write-Log "FAILED: $text"
    Write-Log "log: $log"
    exit 1
}
function Have([string]$name) { return [bool](Get-Command $name -ErrorAction SilentlyContinue) }
function Invoke-Native([string]$program, [string[]]$arguments) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $program @arguments 2>&1 | ForEach-Object { Write-Log "  $_" }
    } finally {
        $ErrorActionPreference = $previous
    }
    return $LASTEXITCODE
}

function Find-Makensis {
    $cmd = Get-Command makensis.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    foreach ($candidate in @(
        (Join-Path $env:ProgramFiles 'NSIS\makensis.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'NSIS\makensis.exe')
    )) {
        if (Test-Path $candidate) { return $candidate }
    }
    return $null
}

function Find-Nasm216 {
    if ($env:ASTRA_NASM_DIR -and (Test-Path (Join-Path $env:ASTRA_NASM_DIR 'nasm.exe'))) {
        return (Resolve-Path $env:ASTRA_NASM_DIR).Path
    }
    foreach ($candidate in @(
        'D:\astra-build\nasm-2.16.03\nasm-2.16.03',
        'C:\tools\nasm-2.16.03',
        'C:\tools\nasm-2.16.03\nasm-2.16.03'
    )) {
        if (Test-Path (Join-Path $candidate 'nasm.exe')) { return $candidate }
    }
    return $null
}

function Find-WasiSysroot {
    foreach ($candidate in @(
        $env:MOZ_WASI_SYSROOT,
        $env:WASI_SYSROOT,
        'D:\astra-build\wasi-34\wasi-sysroot-34.0',
        'D:\astra-build\wasi\wasi-sysroot',
        'C:\tools\wasi-sysroot',
        (Join-Path $env:USERPROFILE '.mozbuild\wasi-sysroot'),
        (Join-Path $env:USERPROFILE '.mozbuild\sysroot-wasm32-wasi')
    )) {
        if ($candidate -and (Test-Path (Join-Path $candidate 'include'))) {
            return (Resolve-Path $candidate).Path
        }
    }
    return $null
}

function Add-UserPaths {
    $paths = @(
        (Join-Path $env:USERPROFILE '.cargo\bin'),
        (Join-Path $env:USERPROFILE '.bun\bin')
    )
    foreach ($p in $paths) {
        if ((Test-Path $p) -and ($env:Path -notlike "*$p*")) { $env:Path = "$p;$env:Path" }
    }
}

# A fresh machine has no Mozilla release key, and `forge fetch` refuses the
# pinned tarball without it. Import it before the multi-minute download so a
# clean clone does not fail after transferring the archive.
function Test-ReleaseKey([string]$fingerprint) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & gpg --list-keys $fingerprint 2>$null | Out-Null
        return ($LASTEXITCODE -eq 0)
    } finally {
        $ErrorActionPreference = $previous
    }
}
function Import-ReleaseKey([string]$fingerprint) {
    if (-not (Have gpg)) {
        Fail 'gpg is required to verify the pinned upstream (install Gpg4win, then re-run)'
    }
    if (Test-ReleaseKey $fingerprint) {
        Write-Log "release key $fingerprint already present"
        return
    }
    $sources = @(
        "hkps://keyserver.ubuntu.com",
        "hkps://keys.openpgp.org",
        "https://keys.openpgp.org/vks/v1/by-fingerprint/$fingerprint",
        "https://keyserver.ubuntu.com/pks/lookup?op=get&search=0x$fingerprint"
    )
    foreach ($source in $sources) {
        Write-Log "importing Mozilla release key from $source"
        if ($source.StartsWith('http')) {
            $keyFile = Join-Path $setupDir 'mozilla-release-key.asc'
            $code = Invoke-Native 'curl.exe' @('-fsSL', '--max-time', '60', '-o', $keyFile, $source)
            if ($code -eq 0 -and (Test-Path $keyFile)) {
                Invoke-Native 'gpg' @('--import', $keyFile) | Out-Null
                Remove-Item $keyFile -Force -ErrorAction SilentlyContinue
            }
        } else {
            Invoke-Native 'gpg' @('--keyserver', $source, '--keyserver-options', 'timeout=25', '--recv-keys', $fingerprint) | Out-Null
        }
        if (Test-ReleaseKey $fingerprint) {
            Write-Log "release key $fingerprint imported"
            return
        }
    }
    Fail "could not import Mozilla's release key $fingerprint; import it manually (gpg --keyserver hkps://keyserver.ubuntu.com --recv-keys $fingerprint)"
}

function To-MsysPath([string]$path) {
    $full = ([IO.Path]::GetFullPath($path)).Replace('\', '/')
    return '/' + $full.Substring(0, 1).ToLower() + $full.Substring(2)
}

# configure fails with "Windows App SDK dir not present!" until mach bootstrap
# has staged winappsdk, windows-rs, dxc and the WASI sysroot under ~/.mozbuild.
# MozillaBuild drops USERPROFILE, so the wrapper re-exports it first.
function Invoke-MachBootstrap {
    $scriptPath = Join-Path $out '.astra-bootstrap-windows.sh'
    $batPath = Join-Path $out '.astra-bootstrap-windows.bat'
    $body = @(
        'set -e'
        'export MSYSTEM=MINGW64'
        'export USERPROFILE="$(cygpath -w "$HOME")"'
        'export MOZBUILD_STATE_PATH="$(cygpath -w "$HOME/.mozbuild")"'
        'export ProgramFiles="${PROGRAMFILES:-C:/Program Files}"'
        'export ProgramW6432="${PROGRAMW6432:-$ProgramFiles}"'
        'export MACH_HIDE_DEV_DRIVE_SUGGESTION=1'
        ("export MOZCONFIG=" + (To-MsysPath (Join-Path $out 'mozconfig.windows')))
        ("cd " + (To-MsysPath (Join-Path $root 'engine')))
        'exec ./mach --no-interactive bootstrap --application-choice=browser --no-agentic-tools'
    )
    Set-Content -Path $scriptPath -Value $body -Encoding ASCII
    Set-Content -Path $batPath -Value ('@call C:\mozilla-build\start-shell.bat -no-start -defterm -c "bash ' + (To-MsysPath $scriptPath) + '"') -Encoding ASCII
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & cmd /C $batPath 2>&1 | ForEach-Object { "$_" } | Tee-Object -FilePath $log -Append
    } finally {
        $ErrorActionPreference = $previous
    }
}

# NASM 3.x crashes the pinned libvpx assembly (D-60, BUILD_TIMES). Resolve a
# 2.16.x tree, downloading one when the machine only has 3.x or nothing.
function Ensure-Nasm216 {
    $needsDownload = $true
    $nasm = Get-Command nasm.exe -ErrorAction SilentlyContinue
    if ($nasm) {
        $version = (& $nasm.Source -v 2>&1 | Select-Object -First 1)
        Write-Log "nasm on PATH: $version"
        if ($version -notmatch 'NASM version 3\.') { return }
    } else {
        Write-Log 'nasm is not on PATH'
    }
    $existing = Find-Nasm216
    if ($existing) {
        $env:ASTRA_NASM_DIR = $existing
        if ($env:Path -notlike "*$existing*") { $env:Path = "$existing;$env:Path" }
        Write-Log "nasm 2.16: $existing"
        return
    }
    $toolsDir = Join-Path $out 'tools'
    $target = Join-Path $toolsDir 'nasm-2.16.03'
    if (Test-Path (Join-Path $target 'nasm.exe')) {
        $env:ASTRA_NASM_DIR = $target
        $env:Path = "$target;$env:Path"
        Write-Log "nasm 2.16: $target"
        return
    }
    if ($DryRun) {
        Write-Log "missing NASM 2.16.03 (would download into $target)"
        return
    }
    New-Item -ItemType Directory -Force -Path $toolsDir | Out-Null
    $zip = Join-Path $toolsDir 'nasm-2.16.03-win64.zip'
    Step 'downloading NASM 2.16.03 (libvpx assembly needs 2.x)'
    $url = 'https://www.nasm.us/pub/nasm/releasebuilds/2.16.03/win64/nasm-2.16.03-win64.zip'
    & curl.exe -fsSL --retry 3 --retry-delay 2 -o $zip $url
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $zip)) { Fail "cannot download NASM 2.16.03 from $url" }
    $extract = Join-Path $toolsDir 'nasm-2.16.03-extract'
    if (Test-Path $extract) { Remove-Item $extract -Recurse -Force }
    Expand-Archive -Path $zip -DestinationPath $extract -Force
    $inner = Get-ChildItem $extract -Directory | Select-Object -First 1
    if (-not $inner) { Fail 'NASM archive had no directory' }
    New-Item -ItemType Directory -Force -Path $target | Out-Null
    Copy-Item (Join-Path $inner.FullName '*') $target -Recurse -Force
    Remove-Item $zip, $extract -Recurse -Force
    $env:ASTRA_NASM_DIR = $target
    $env:Path = "$target;$env:Path"
    Write-Log "nasm 2.16: $target"
}

# Firefox will not vendor a crate nobody audited: `mach vendor rust` stops with
# "Missing audit for <crate> (requires ['safe-to-deploy'])" and the build then
# fails at "no matching package named <crate>". The blocker crate pins
# adblock =0.12.1, so a clean clone needs that exemption recorded before
# vendoring. Without this, ./setup.sh is not reproducible on this base (D-60).
function Add-SupplyChainExemptions([string]$engine) {
    $config = Join-Path $engine 'supply-chain\config.toml'
    $blocker = Join-Path $engine 'toolkit\components\astra_blocker_engine\Cargo.toml'
    if (-not (Test-Path $config) -or -not (Test-Path $blocker)) { return }
    $m = [regex]::Match((Get-Content $blocker -Raw), 'adblock\s*=\s*\{[^}]*version\s*=\s*"=?([0-9][^"]*)"')
    if (-not $m.Success) { return }
    $version = $m.Groups[1].Value
    $text = Get-Content $config -Raw
    if ($text -match "(?m)^\[\[exemptions\.adblock\]\]") {
        Write-Log "adblock $version exemption already recorded"
        return
    }
    Add-Content -Path $config -Value "`n[[exemptions.adblock]]`nversion = ""$version""`ncriteria = ""safe-to-deploy""`n"
    Write-Log "adblock $version exemption recorded (cargo-vet, D-60)"
}

function Install-Winget([string]$id, [string]$command) {
    if (Have $command) { return $true }
    if ($DryRun) { Write-Log "missing $command (would install $id)"; return $false }
    if (-not (Have winget)) { Write-Log "missing $command and winget; install $id manually"; return $false }
    Step "installing $id"
    & winget install --id $id -e --source winget --silent --accept-package-agreements --accept-source-agreements
    Add-UserPaths
    return (Have $command)
}

function Install-Bun {
    if (Have bun) { return $true }
    if ($DryRun) { Write-Log 'missing bun (would install from https://bun.sh/install.ps1)'; return $false }
    Step 'installing Bun'
    Invoke-RestMethod https://bun.sh/install.ps1 | Invoke-Expression
    Add-UserPaths
    return (Have bun)
}

function Require-Tools {
    Start-Phase 'checking prerequisites'
    $missing = @()
    if (-not (Install-Winget 'Git.Git' 'git')) { $missing += 'git' }
    if (-not (Install-Winget 'Python.Python.3.12' 'python')) { $missing += 'python' }
    if (-not (Install-Winget 'OpenJS.NodeJS.LTS' 'node')) { $missing += 'node' }
    if (-not (Install-Winget 'Rustlang.Rustup' 'cargo')) { $missing += 'cargo' }
    if (-not (Install-Winget 'ezwinports.make' 'make')) { $missing += 'make' }
    if (-not (Install-Winget 'Mozilla.sccache' 'sccache')) { $missing += 'sccache' }
    Add-UserPaths
    if (-not (Have cargo)) { $missing += 'cargo' }
    if (-not (Install-Bun)) { $missing += 'bun' }
    if ((Have git) -and -not $DryRun) {
        & git -C $root config core.longpaths true
        & git -C $root config core.autocrlf false
        # `forge fetch` creates a fresh git baseline inside engine/, which has
        # its own config, so the repo-local setting above cannot reach it.
        # test262 contains paths over MAX_PATH and `git add -A` fails without
        # this documented Git-for-Windows setting (WINDOWS_PORT.md).
        & git config --global core.longpaths true
    }
    if (Have cargo) {
        if (-not (Have cbindgen)) {
            if ($DryRun) {
                Write-Log 'missing cbindgen (would cargo install cbindgen --locked --version 0.29.4)'
            } else {
                Step 'installing cbindgen 0.29.4'
                & cargo install cbindgen --locked --version 0.29.4
                Add-UserPaths
            }
        }
        if (-not (Have cbindgen)) { $missing += 'cbindgen' }
    }

    $mozillaBuild = 'C:\mozilla-build\start-shell.bat'
    if (-not (Test-Path $mozillaBuild)) { $missing += 'MozillaBuild (C:\mozilla-build)' }
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (-not (Test-Path $vswhere)) {
        if ($DryRun) { Write-Log 'missing Visual Studio Build Tools (would install VCTools workload)' }
        else {
            Step 'installing Visual Studio Build Tools (VCTools workload)'
            & winget install --id Microsoft.VisualStudio.2022.BuildTools -e --source winget --silent `
                --accept-package-agreements --accept-source-agreements `
                --override '--wait --quiet --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended'
        }
        if (-not (Test-Path $vswhere)) { $missing += 'Visual Studio Build Tools' }
    }
    if (-not $SkipInstaller) {
        if (-not (Find-Makensis)) {
            if (-not (Install-Winget 'NSIS.NSIS' 'makensis.exe')) { $missing += 'makensis' }
        }
        if (-not (Find-Makensis)) { $missing += 'makensis' }
    }
    if ($missing.Count -gt 0) {
        Write-Log ("missing prerequisites: " + ($missing -join ', '))
        if ($DryRun) { return }
        Fail 'prerequisites are still missing after install attempts'
    }
    Write-Log 'prerequisites ok'
    Complete-Phase 'checking prerequisites'
}

function Run([string]$name, [scriptblock]$body) {
    Start-Phase $name
    $global:LASTEXITCODE = 0
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $body 2>&1 | ForEach-Object { "$_" } | Tee-Object -FilePath $log -Append
    } finally {
        $ErrorActionPreference = $previous
    }
    if ($LASTEXITCODE -ne 0) { Fail "$name (exit $LASTEXITCODE)" }
    Complete-Phase $name
}

if ($Check) {
    Step 'checking the packaged build'
    $zip = Get-ChildItem (Join-Path $out 'release') -Filter 'Astra-*-windows-x86_64.zip' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $zip) { Fail 'no packaged Windows zip (run setup first)' }
    Write-Log "package: $($zip.FullName)"
    $hash = Get-FileHash -Algorithm SHA256 $zip.FullName
    Write-Log "sha256: $($hash.Hash.ToLowerInvariant())"
    exit 0
}

Write-Log "Astra Windows setup -> $root"
Write-Log "host: $([Environment]::OSVersion.VersionString) x64=$([Environment]::Is64BitOperatingSystem)"
if (-not [Environment]::Is64BitOperatingSystem) { Fail 'x64 Windows is required' }

# Baselines are first-run estimates; later runs reuse measured times from
# out/setup/timings.json so the remaining-time line gets sharper.
Add-Phase 'checking prerequisites' 2
Add-Phase 'building astra-forge' 1
if ($EngineSource) {
    Add-Phase 'linking reusable engine source' 0.2
} else {
    Add-Phase 'fetching pinned upstream' 6
}
Add-Phase 'rendering mozconfig' 0.5
if (-not $SkipBuild) { Add-Phase 'bootstrapping engine toolchains' 5 }
if (-not $SkipUi) { Add-Phase 'building the chrome UI bundle' 2 }
Add-Phase 'regenerating the host jar manifest' 0.2
Add-Phase 'applying overlay + patch series' 0.5
if (-not $SkipBuild) {
    Add-Phase 'vendoring Rust crates' 4
    Add-Phase 'building the engine' 150
}
if (-not $SkipPackage) {
    Add-Phase 'packaging Windows release' 3
    Add-Phase 'verifying the package' 1
}

$totalMinutes = 0.0
foreach ($item in $script:phaseOrder) { $totalMinutes += $script:phaseState[$item].Baseline }
Write-Log ''
Write-Log ("plan: {0} steps, about {1} on a first run" -f `
    $script:phaseOrder.Count, (Format-Span ([TimeSpan]::FromMinutes($totalMinutes))))
foreach ($item in $script:phaseOrder) {
    Write-Log ("  {0,-36} ~{1}" -f $item, (Format-Span ([TimeSpan]::FromMinutes($script:phaseState[$item].Baseline))))
}

Require-Tools

# Git Bash launches this script with USERPROFILE unset and HOME mangled
# ("C:UsersRem"). Python's Path.home() on Windows reads USERPROFILE, so mach
# dies before configure (and `mach vendor rust` fails silently). Resolve the
# real profile through .NET and pin it for every child process.
$userProfilePath = [Environment]::GetFolderPath('UserProfile')
if (-not $userProfilePath) { $userProfilePath = $env:USERPROFILE }
$env:USERPROFILE = $userProfilePath
$env:HOME = $userProfilePath
if (-not $env:MOZBUILD_STATE_PATH) {
    $env:MOZBUILD_STATE_PATH = Join-Path $userProfilePath '.mozbuild'
}
Write-Log "profile: $userProfilePath"

function Write-LinkedPath([string]$label, [string]$path) {
    $item = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
    if ($item -and $item.LinkType) {
        Write-Log ("{0}: {1} -> {2}" -f $label, $path, ($item.Target -join ', '))
    } else {
        Write-Log ("{0}: {1}" -f $label, $path)
    }
}
Write-LinkedPath 'mozbuild state' $env:MOZBUILD_STATE_PATH
$cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $userProfilePath '.cargo' }
$rustupHome = if ($env:RUSTUP_HOME) { $env:RUSTUP_HOME } else { Join-Path $userProfilePath '.rustup' }
Write-LinkedPath 'cargo home' $cargoHome
Write-LinkedPath 'rustup home' $rustupHome

if ($DryRun) {
    Write-Log ''
    Write-Log 'plan:'
    Write-Log "  jobs:     $Jobs"
    Write-Log "  engine:   $(if ($EngineSource) { "reuse $EngineSource" } else { 'forge fetch pinned Firefox ESR' })"
    Write-Log "  objdir:   $(if ($ObjDir) { $ObjDir } else { 'engine\obj-astra-windows' })"
    Write-Log "  ui:       $(if ($SkipUi) { 'reuse existing bundle' } else { 'bun install + build:chrome' })"
    Write-Log "  build:    $(if ($SkipBuild) { 'skip' } else { 'forge config + overlay + forge build --os windows' })"
    Write-Log "  package:  $(if ($SkipPackage) { 'skip' } else { 'portable zip' + $(if ($SkipInstaller) { '' } else { ' + setup.exe' }) })"
    Write-Log '  output:   out\release\Astra-<version>-windows-x86_64.zip (+ .sha256, + setup.exe)'
    exit 0
}

$forge = Join-Path $root 'forge\astra-forge\target\release\astra-forge.exe'
Run 'building astra-forge' {
    & cargo build --release --manifest-path (Join-Path $root 'forge\astra-forge\Cargo.toml')
    if ($LASTEXITCODE -ne 0) { throw 'cargo build failed' }
}

$engine = Join-Path $root 'engine'
if ($EngineSource) {
    $source = (Resolve-Path $EngineSource).Path
    if (Test-Path $engine) {
        $item = Get-Item $engine -Force
        if (-not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            Fail "$engine exists and is not a junction; move it aside or omit -EngineSource"
        }
    } else {
        Start-Phase 'linking reusable engine source'
        New-Item -ItemType Junction -Path $engine -Target $source | Out-Null
        Complete-Phase 'linking reusable engine source'
    }
    Write-Log "engine: $engine -> $source"
    Skip-Phase 'linking reusable engine source'
} else {
    if (-not (Test-Path (Join-Path $engine 'mach'))) {
        $pin = Get-Content (Join-Path $root 'upstream.toml') -Raw
        $key = [regex]::Match($pin, '(?m)^\s*signing_key_fingerprint\s*=\s*"([0-9A-Fa-f]{40})"')
        if (-not $key.Success) { Fail 'upstream.toml has no 40-character signing_key_fingerprint' }
        Import-ReleaseKey $key.Groups[1].Value
        Run 'fetching pinned upstream' { & $forge fetch }
    } else {
        Write-Log "engine: existing source at $engine"
        Skip-Phase 'fetching pinned upstream'
    }
}

$configArgs = @('config', '--os', 'windows', '--branding', 'astra')
if ($ObjDir) {
    New-Item -ItemType Directory -Force -Path $ObjDir | Out-Null
    $configArgs += @('--objdir', $ObjDir)
}
Run 'rendering mozconfig' { & $forge @configArgs }
$mozconfig = Join-Path $root 'out\mozconfig.windows'
if (-not $SkipBuild) {
    Start-Phase 'bootstrapping engine toolchains'
    Invoke-MachBootstrap
    Complete-Phase 'bootstrapping engine toolchains'
}
$wasi = Find-WasiSysroot
if ($wasi) {
    $wasiOption = $wasi -replace '\\', '/'
    # forge config already wrote the opt-out when it could not see a sysroot;
    # the two lines are mutually exclusive.
    $kept = @(Get-Content $mozconfig | Where-Object {
        $_ -notmatch '^\s*ac_add_options\s+--without-wasm-sandboxed-libraries\s*$'
    })
    # PowerShell 5.1's -Encoding UTF8 writes a BOM, and bash rejects it as a
    # command on line 1. WriteAllLines uses UTF-8 without a BOM.
    [IO.File]::WriteAllLines($mozconfig, [string[]]$kept)
    $current = Get-Content $mozconfig -Raw
    if ($current -notmatch [regex]::Escape("--with-wasi-sysroot=$wasiOption")) {
        Add-Content -Path $mozconfig -Value "`nac_add_options --with-wasi-sysroot=$wasiOption"
    }
    Write-Log "wasi sysroot: $wasi"
} else {
    $text = Get-Content $mozconfig -Raw
    if ($text -notmatch '--without-wasm-sandboxed-libraries') {
        Add-Content -Path $mozconfig -Value "`nac_add_options --without-wasm-sandboxed-libraries"
    }
    Write-Log 'wasi sysroot: not found; building with --without-wasm-sandboxed-libraries'
}

if (-not $SkipUi) {
    Run 'building the chrome UI bundle' {
        Push-Location (Join-Path $root 'ui')
        try {
            & bun install --frozen-lockfile
            if ($LASTEXITCODE -ne 0) { throw 'bun install failed' }
            & bun run --filter '@astra/frame' build:chrome
            if ($LASTEXITCODE -ne 0) { throw 'build:chrome failed' }
        } finally { Pop-Location }
    }
}

Run 'regenerating the host jar manifest' { & node (Join-Path $root 'tools\stage-host-jar.mjs') }
Run 'applying overlay + patch series' { & $forge overlay --os windows }

if (-not $SkipBuild) {
    Ensure-Nasm216
    # A server left by a different sccache build rejects this client's
    # requests ("invalid value: integer 13"). Start clean on every run.
    Get-Process sccache -ErrorAction SilentlyContinue | Stop-Process -Force
    # Force this checkout's rendered mozconfig. The objdir may remember a
    # different one from another checkout; a changed file also makes mach
    # regenerate backend.mk with the NASM above.
    $env:MOZCONFIG = Join-Path $root 'out\mozconfig.windows'
    if ($env:ASTRA_NASM_DIR) {
        $nasmExe = (Join-Path $env:ASTRA_NASM_DIR 'nasm.exe') -replace '\\', '/'
        $moz = Get-Content $env:MOZCONFIG -Raw
        if ($moz -notmatch [regex]::Escape("export NASM=$nasmExe")) {
            Add-Content -Path $env:MOZCONFIG -Value "export NASM=$nasmExe"
        }
    }
    # The patch series needs its crates vendored before mach can resolve them,
    # and vendoring refuses unaudited crates. `forge import` is the step that
    # runs `mach vendor rust`, so the exemption goes in first (D-60).
    Add-SupplyChainExemptions (Join-Path $root 'engine')
    Run 'vendoring Rust crates' { & $forge import --os windows }
    $buildArgs = @('build', '--os', 'windows', '--jobs', $Jobs)
    if ($Faster) { $buildArgs += '--faster' }
    Run 'building the engine' { & $forge @buildArgs }
}

if (-not $SkipPackage) {
    $package = Join-Path $root 'tools\package-windows.ps1'
    $packageArgs = @{}
    if (-not $SkipInstaller) { $packageArgs.Installer = $true }
    Run 'packaging Windows release' { & $package @packageArgs }

    Start-Phase 'verifying the package'
    $zip = Get-ChildItem (Join-Path $out 'release') -Filter 'Astra-*-windows-x86_64.zip' |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $zip) { Fail 'package produced no zip' }
    $sha = "$($zip.FullName).sha256"
    if (-not (Test-Path $sha)) { Fail "package produced no sha256 for $($zip.Name)" }
    $windowsTar = Join-Path $env:SystemRoot 'System32\tar.exe'
    if (-not (Test-Path $windowsTar)) { $windowsTar = 'tar.exe' }
    $listing = & $windowsTar -tf $zip.FullName
    if ($LASTEXITCODE -ne 0 -or -not ($listing -match 'Astra/astra.exe')) {
        Fail "package does not contain Astra/astra.exe"
    }
    if (-not $SkipInstaller) {
        $setup = Get-ChildItem (Join-Path $out 'release') -Filter 'Astra-*-windows-x86_64-setup.exe' |
            Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if (-not $setup) { Fail 'installer was requested but no setup.exe was produced' }
        Write-Log "installer: $($setup.FullName)"
    }
    Write-Log "package: $($zip.FullName)"
    Write-Log "sha256:  $((Get-FileHash -Algorithm SHA256 $zip.FullName).Hash.ToLowerInvariant())"
    Complete-Phase 'verifying the package'
}

Step 'timeline'
foreach ($item in $script:phaseOrder) {
    $phase = $script:phaseState[$item]
    $seconds = if ($null -ne $phase.Actual) { $phase.Actual } else { 0 }
    Write-Log ("  {0,-36} {1}" -f $phase.Name, (Format-Span ([TimeSpan]::FromSeconds($seconds))))
}
Write-Log ("  {0,-36} {1}" -f 'total', (Format-Span ((Get-Date) - $script:runStart)))

Step 'done'
Write-Log "log: $log"
exit 0

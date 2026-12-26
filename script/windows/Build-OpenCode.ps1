#Requires -Version 5.1
<#
.SYNOPSIS
Prepares a Windows checkout and builds the local OpenCode CLI/TUI.
.DESCRIPTION
Uses the Bun version pinned by package.json, bootstrapping it under .cache
with npm if needed. The upstream build replaces dist/windows-cli.
#>
[CmdletBinding(DefaultParameterSetName = 'Build')]
param(
    [Parameter(ParameterSetName = 'Setup')][switch]$SetupOnly,
    [Parameter(ParameterSetName = 'Build')][switch]$SkipInstall,
    [Parameter(ParameterSetName = 'Build')][switch]$SkipRipgrep,
    [Parameter(ParameterSetName = 'Build')][switch]$Baseline,
    [Parameter(ParameterSetName = 'Build')][switch]$Zip,
    [Parameter(ParameterSetName = 'Build')][string]$WebDir
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Run this script on Windows.' }
$root = (Resolve-Path -LiteralPath "$PSScriptRoot\..\..").Path
if ($WebDir) {
    $WebDir = (Resolve-Path -LiteralPath $WebDir).Path
    if (-not (Test-Path -LiteralPath "$WebDir\index.html" -PathType Leaf)) {
        throw 'WebDir must contain a prebuilt Rune Web index.html.'
    }
}

function Get-ProjectBun {
    $manager = (Get-Content -Raw -LiteralPath "$root\package.json" | ConvertFrom-Json).packageManager
    if ($manager -notmatch '^bun@(\d+\.\d+\.\d+)$') { throw "Unsupported packageManager: $manager" }
    $version = $Matches[1]
    $globalBun = Get-Command bun.exe -CommandType Application -ErrorAction SilentlyContinue
    if ($globalBun -and (& $globalBun.Source --version) -eq $version) { return $globalBun.Source }

    # Modified: Windows PowerShell 5.1-compatible architecture detection.
    $architecture = $env:PROCESSOR_ARCHITEW6432
    if (-not $architecture) {
        $architecture = $env:PROCESSOR_ARCHITECTURE
    }

    $cpu = switch ([string]$architecture) {
        'AMD64' { 'x64' }
        'X64'   { 'x64' }
        'ARM64' { 'aarch64' }
        default { throw "Unsupported Windows architecture: $architecture" }
    }

    $package = "@oven/bun-windows-$cpu"
    $prefix = "$root\.cache\bun-$version-$cpu"
    $localBun = "$prefix\node_modules\$package\bin\bun.exe"
    if (-not (Test-Path -LiteralPath $localBun -PathType Leaf)) {
        if ($SkipInstall -or -not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
            throw "Install Bun $version on PATH, or install Node.js with npm and run without -SkipInstall."
        }
        Write-Host "Installing $package@$version under $prefix"
        & npm.cmd install --prefix $prefix --no-save --no-package-lock --ignore-scripts --no-fund --no-audit "$package@$version" | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "Bun bootstrap failed (exit $LASTEXITCODE)." }
    }
    if ((& $localBun --version) -ne $version) { throw "Expected Bun $version in $prefix." }
    return $localBun
}

$previous = @{}
foreach ($name in 'PATH', 'HUSKY', 'OPENCODE_TARGET', 'OPENCODE_CHANNEL', 'OPENCODE_VERSION', 'OPENCODE_WEB_DIR') {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name)
}
Push-Location -LiteralPath $root
try {
    $bun = Get-ProjectBun
    $env:PATH = "$(Split-Path -Parent $bun);$env:PATH"
    $env:HUSKY = '0'
    $arch = & $bun -p 'process.arch'
    if ($arch -notin 'x64', 'arm64') { throw "Unsupported Bun architecture: $arch" }
    if ($Baseline -and $arch -ne 'x64') { throw '-Baseline requires x64 Bun.' }
    Write-Host "Bun $(& $bun --version) ($arch) - $bun"
    if (-not $SkipInstall) {
        & $bun install --frozen-lockfile
        if ($LASTEXITCODE -ne 0) { throw "bun install failed (exit $LASTEXITCODE)." }
    }
    if ($SetupOnly) { return }

    $env:OPENCODE_TARGET = "windows-$arch"
    if ($Baseline) { $env:OPENCODE_TARGET += '-baseline' }
    $env:OPENCODE_CHANNEL = 'local'
    $env:OPENCODE_VERSION = $null
    # build.ts resolves --outdir from packages/cli and removes the whole directory.
    $flags = @('--single', '--skip-install', '--outdir=../../dist/windows-cli')
    if ($WebDir) { $env:OPENCODE_WEB_DIR = $WebDir } else { $flags += '--skip-web-ui' }
    if ($SkipRipgrep) { $flags += '--skip-ripgrep' }
    & $bun run --cwd packages/cli build @flags
    if ($LASTEXITCODE -ne 0) { throw "CLI build failed (exit $LASTEXITCODE)." }

    $bin = "$root\dist\windows-cli\cli-$env:OPENCODE_TARGET\bin"
    $exe = "$bin\opencode.exe"
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "Missing executable: $exe" }
    & $exe --version
    if ($LASTEXITCODE -ne 0) { throw "opencode.exe --version failed (exit $LASTEXITCODE)." }
    Copy-Item -LiteralPath "$PSScriptRoot\Start-OpenCodeLan.ps1" -Destination $bin
    $binaryHash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256 -ErrorAction Stop).Hash
    if ($Zip) {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $archive = "$root\dist\windows-cli\opencode-$env:OPENCODE_TARGET.zip"
        $pending = "$archive.partial.zip"
        $files = @($exe, "$bin\Start-OpenCodeLan.ps1", "$PSScriptRoot\README.ko.md", "$root\LICENSE")
        # build.ts clears this output directory. Never reuse a previous attempt's ZIP.
        if ((Test-Path -LiteralPath $archive) -or (Test-Path -LiteralPath $pending)) {
            throw "Unexpected existing archive or partial ZIP: $archive"
        }
        try {
            # Windows PowerShell can emit a non-terminating error and leave a ZIP without the executable.
            Compress-Archive -LiteralPath $files -DestinationPath $pending -CompressionLevel Fastest -ErrorAction Stop
            $zipFile = [IO.Compression.ZipFile]::OpenRead($pending)
            try {
                foreach ($file in $files) {
                    $entry = $zipFile.GetEntry([IO.Path]::GetFileName($file))
                    if (!$entry -or $entry.Length -ne (Get-Item -LiteralPath $file).Length) {
                        throw "Missing or incomplete ZIP entry: $file"
                    }
                }
                $stream = $zipFile.GetEntry('opencode.exe').Open()
                try {
                    if ((Get-FileHash -InputStream $stream -Algorithm SHA256 -ErrorAction Stop).Hash -ne $binaryHash) {
                        throw 'Archived opencode.exe differs from the build.'
                    }
                } finally { $stream.Dispose() }
            } finally { $zipFile.Dispose() }
            $archiveHash = (Get-FileHash -LiteralPath $pending -Algorithm SHA256 -ErrorAction Stop).Hash
            [IO.File]::Move($pending, $archive)
        } finally {
            if (Test-Path -LiteralPath $pending -PathType Leaf) { Remove-Item -LiteralPath $pending }
        }
        Write-Host "Archive: $archive"
        Write-Host "SHA256: $archiveHash"
    }
    Write-Host "Ready: $exe"
    Write-Host "EXE SHA256: $binaryHash"
    Write-Host "LAN launcher: $bin\Start-OpenCodeLan.ps1"
}
finally {
    Pop-Location
    foreach ($name in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process')
    }
}

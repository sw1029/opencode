#Requires -Version 5.1
<#
.SYNOPSIS
Prepares detached baseline, prompt and compaction worktrees, or scopes an action to one of them.
.DESCRIPTION
Run from the primary checkout. Creation pins one local ref, applies optional Git patches
only to their named slots, and prints the completed lab manifest as JSON. No fetch,
package install, build or model call. Use a fresh name for each new set of worktrees.
Use -ConfigFile for shared OpenCode settings. -PromptMode and -CompactionMode each
select original or a module ID under packages/core/src/session/lab/<kind>/<id>.ts.
-Timing sync or background overrides compaction.background independently.
Use -Measure to direct local session traces and command diagnostics to fresh
events.jsonl and stderr.log files. The single-model guide uses PowerShell 7.4+.
.EXAMPLE
.\Invoke-OpenCodeLab.ps1 -Name trial -PromptPatch .\prompt.patch -WhatIf
.EXAMPLE
.\Invoke-OpenCodeLab.ps1 -Name trial -Slot prompt -RunId cold1 -Action { git status --short }
#>
[CmdletBinding(DefaultParameterSetName = 'Create', SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_-]*$')][string]$Name,
    [Parameter(ParameterSetName = 'Create')][string]$BaseRef = 'origin/dev',
    [Parameter(ParameterSetName = 'Create')][string]$PromptPatch,
    [Parameter(ParameterSetName = 'Create')][string]$CompactionPatch,
    [Parameter(Mandatory, ParameterSetName = 'Use')][ValidateSet('baseline', 'prompt', 'compaction')][string]$Slot,
    [Parameter(ParameterSetName = 'Use')][ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_-]*$')][string]$RunId = 'local',
    [Parameter(ParameterSetName = 'Use')][string]$ConfigFile,
    [Parameter(ParameterSetName = 'Use')][ValidateRange(0,2147483647)][int]$Seed,
    [Parameter(ParameterSetName = 'Use')][ValidatePattern('(?-i)^[a-z][a-z0-9_-]*\z')][string]$PromptMode = 'original',
    [Parameter(ParameterSetName = 'Use')][ValidatePattern('(?-i)^[a-z][a-z0-9_-]*\z')][string]$CompactionMode = 'original',
    [Parameter(ParameterSetName = 'Use')][ValidateSet('original', 'sync', 'background')][string]$Timing = 'original',
    [Parameter(ParameterSetName = 'Use')][switch]$Measure,
    [Parameter(Mandatory, ParameterSetName = 'Use')][scriptblock]$Action
)

$ErrorActionPreference = 'Stop'
if ($env:GIT_DIR -or $env:GIT_WORK_TREE -or $env:GIT_INDEX_FILE -or $env:GIT_COMMON_DIR) {
    throw 'Run outside a Git hook, without Git directory, worktree or index overrides.'
}
$repo = (Resolve-Path -LiteralPath "$PSScriptRoot\..\..").Path
$lab = Join-Path (Split-Path -Parent $repo) "opencode-lab\$Name"
$manifest = Join-Path $lab 'lab.json'

function Invoke-LabGit([string]$Directory, [string[]]$Arguments) {
    & git -C $Directory @Arguments
    if ($LASTEXITCODE -ne 0) { throw "git $($Arguments[0]) failed in $Directory (exit $LASTEXITCODE)." }
}

if ($PSCmdlet.ParameterSetName -eq 'Create') {
    if (Test-Path -LiteralPath $lab) { throw "Lab already exists: $lab. Use -Slot or choose a new -Name." }
    $commit = Invoke-LabGit $repo @('rev-parse', '--verify', '--end-of-options', "$BaseRef^{commit}")
    $patches = [ordered]@{ baseline = $null; prompt = $PromptPatch; compaction = $CompactionPatch }
    $slots = foreach ($key in $patches.Keys) {
        $patch = $null
        if ($patches[$key]) {
            $file = Get-Item -LiteralPath $patches[$key]
            if ($file -isnot [IO.FileInfo] -or !$file.Length) { throw "Expected a non-empty patch file for $key." }
            $patch = @{ path = $file.FullName; sha256 = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash }
        }
        [ordered]@{ slot = $key; worktree = (Join-Path $lab $key); patch = $patch }
    }
    $plan = [ordered]@{ version = 1; name = $Name; repo = $repo; baseRef = $BaseRef; commit = $commit; slots = $slots }
    $json = $plan | ConvertTo-Json -Depth 5
    if (!$PSCmdlet.ShouldProcess($lab, "Create three detached worktrees at $commit and apply specified patches")) {
        if ($WhatIfPreference) { $json }
        return
    }
    New-Item -ItemType Directory -Path $lab | Out-Null
    foreach ($entry in $slots) {
        Invoke-LabGit $repo @('worktree', 'add', '--quiet', '--detach', $entry.worktree, $commit)
        if ($entry.patch) {
            Invoke-LabGit $entry.worktree @('apply', '--check', '--', $entry.patch.path)
            Invoke-LabGit $entry.worktree @('apply', '--', $entry.patch.path)
        }
    }
    # Only a fully prepared group is usable. Leave failed worktrees intact for inspection.
    [IO.File]::WriteAllText($manifest, $json)
    return $json
}

$plan = Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json
$tree = Join-Path $lab $Slot
if ($plan.repo -ne $repo -or !(Test-Path -LiteralPath "$tree\.git" -PathType Leaf) -or
    (Invoke-LabGit $tree @('rev-parse', 'HEAD')) -ne $plan.commit) {
    throw "Expected a worktree at the recorded base commit in $tree."
}
$run = Join-Path $lab "runtime\$Slot\$RunId"
# Older invocations selected OpenCode's timing through -CompactionMode.
if ($CompactionMode -in 'sync', 'background') {
    if ($PSBoundParameters.ContainsKey('Timing')) { throw 'Specify compaction timing only once using -Timing.' }
    $Timing = $CompactionMode
    $CompactionMode = 'original'
}
if (($Measure -or $PSBoundParameters.ContainsKey('Seed') -or $PromptMode -ne 'original' -or $CompactionMode -ne 'original') -and
    !(Test-Path -LiteralPath "$tree\packages\core\src\session\lab.ts" -PathType Leaf)) {
    throw "The selected worktree lacks the OpenCode Lab patch: $tree"
}
$modes = [ordered]@{ prompt = $PromptMode; compaction = $CompactionMode }
$flags = @(
    foreach ($kind in $modes.Keys) {
        $id = $modes[$kind]
        if ($id -eq 'original') {
            if ($PSBoundParameters.ContainsKey("$($kind)Mode")) { "-lab_$kind" }
            continue
        }
        $module = "$tree\packages\core\src\session\lab\$kind\$id.ts"
        if (!(Test-Path -LiteralPath $module -PathType Leaf)) { throw "Missing $kind implementation: $module" }
        "lab_$kind"
    }
)
if (!$PSCmdlet.ShouldProcess($tree, "Run action with state under $run")) { return }
$environment = @{
    HARNESSLAB_SLOT = $Slot
    HARNESSLAB_RUN_ID = $RunId
    HARNESSLAB_BASE = $plan.commit
    HARNESSLAB_PROMPT = $PromptMode
    HARNESSLAB_COMPACTION = $CompactionMode
    HARNESSLAB_SEED = $null
    HARNESSLAB_TRACE = $null
    HOME = "$run\home"
    USERPROFILE = "$run\home"
    XDG_CONFIG_HOME = "$run\config"
    XDG_DATA_HOME = "$run\data"
    XDG_STATE_HOME = "$run\state"
    XDG_CACHE_HOME = "$run\cache"
    TEMP = "$run\tmp"
    TMP = "$run\tmp"
    TMPDIR = "$run\tmp"
    OPENCODE_TEST_HOME = "$run\home"
    OPENCODE_DB = "$run\data\opencode.db"
    OPENCODE_CONFIG_DIR = "$run\config\opencode"
    OPENCODE_CONFIG = $null
    OPENCODE_CONFIG_CONTENT = $null
    OPENCODE_CLI_CONFIG_CONTENT = $null
    OPENCODE_FLAGS = $null
    OPENCODE_DISABLE_AUTOUPDATE = '1'
    OPENCODE_DISABLE_MODELS_FETCH = '1'
    HUSKY = '0'
}
if ($PSBoundParameters.ContainsKey('Seed')) { $environment.HARNESSLAB_SEED = [string]$Seed }
if ($ConfigFile) {
    $file = Get-Item -LiteralPath $ConfigFile
    if ($file -isnot [IO.FileInfo]) { throw 'Expected an OpenCode configuration file.' }
    $environment.OPENCODE_CONFIG = $file.FullName
}
if ($flags.Count) { $environment.OPENCODE_FLAGS = $flags -join ',' }
if ($Timing -in 'sync', 'background') {
    # OpenCode merges the inline override with the settings in OPENCODE_CONFIG.
    $environment.OPENCODE_CONFIG_CONTENT = @{
        compaction = @{ background = ($Timing -eq 'background') }
    } | ConvertTo-Json -Compress
}
if ($Measure) {
    $environment.HARNESSLAB_TRACE = "$run\events.jsonl"
    $stderr = "$run\stderr.log"
    if ((Test-Path -LiteralPath $environment.HARNESSLAB_TRACE) -or (Test-Path -LiteralPath $stderr)) {
        throw "Trace or stderr already exists for RunId $RunId. Choose a new -RunId."
    }
}
foreach ($dir in 'home', 'config\opencode', 'data', 'state', 'cache', 'tmp') {
    [IO.Directory]::CreateDirectory((Join-Path $run $dir)) | Out-Null
}
$previous = @{}
Push-Location -LiteralPath $tree
try {
    foreach ($key in $environment.Keys) {
        $previous[$key] = [Environment]::GetEnvironmentVariable($key)
        Set-Item -LiteralPath "Env:$key" -Value $environment[$key]
    }
    if (!$Measure) {
        & $Action
        return
    }
    try {
        & $Action 2> $stderr
        if ($LASTEXITCODE -ne 0) { throw "Native command failed (exit $LASTEXITCODE)." }
    }
    catch {
        Write-Warning "OpenCode Lab failed for RunId $RunId. See $stderr"
        throw
    }
}
finally {
    Pop-Location
    foreach ($key in $previous.Keys) {
        Set-Item -LiteralPath "Env:$key" -Value $previous[$key]
    }
}

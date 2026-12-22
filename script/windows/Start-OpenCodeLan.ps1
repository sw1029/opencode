#Requires -Version 5.1
<#
.SYNOPSIS
Runs the adjacent OpenCode CLI against an OpenAI-compatible LAN server.
.DESCRIPTION
Pass the API root (including /v1 if needed), never a completion URL.
-ListModels queries the gateway only. -Check also verifies CLI registration.
Without either switch, start the TUI or use -Prompt for one request.
#>
[CmdletBinding(DefaultParameterSetName = 'Run')]
param(
    [Parameter(Mandatory)][string]$BaseUrl,
    [Parameter(Mandatory, ParameterSetName = 'List')][switch]$ListModels,
    [Parameter(Mandatory, ParameterSetName = 'Run')]
    [Parameter(Mandatory, ParameterSetName = 'Check')]
    [ValidatePattern('^[^#{}\s]+$')][string]$ModelId,
    [Parameter(Mandatory, ParameterSetName = 'Check')][switch]$Check,
    [Parameter(ParameterSetName = 'Run')][ValidateNotNullOrEmpty()][string]$Prompt,
    [ValidatePattern('^[A-Za-z_][A-Za-z0-9_]*$')][string]$ApiKeyEnv,
    [ValidateRange(1, 2147483647)][int]$ContextWindow,
    [ValidateRange(1, 2147483647)][int]$MaxOutput,
    [switch]$NoTools,
    [string]$ExePath
)

$ErrorActionPreference = 'Stop'
$uri = $null
if (-not [uri]::TryCreate($BaseUrl, [UriKind]::Absolute, [ref]$uri) -or
    $uri.Scheme -notin 'http', 'https' -or -not $uri.Host -or
    $uri.UserInfo -or $uri.Query -or $uri.Fragment -or
    $uri.AbsolutePath.TrimEnd('/') -match '/(models|chat/completions|responses)$') {
    throw 'Use an HTTP(S) API root without credentials, query or fragment, e.g. http://192.168.1.20:8000/v1'
}
$endpoint = $uri.AbsoluteUri.TrimEnd('/')
if ($ApiKeyEnv) {
    if ([string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($ApiKeyEnv))) {
        throw "API key environment variable is empty: $ApiKeyEnv"
    }
    if ($uri.Scheme -eq 'http' -and -not $uri.IsLoopback) {
        Write-Warning 'HTTP sends the API key in clear text. Use HTTPS for a protected endpoint.'
    }
}

if ($ListModels -or $Check) {
    $headers = @{}
    if ($ApiKeyEnv) { $headers.Authorization = "Bearer $([Environment]::GetEnvironmentVariable($ApiKeyEnv))" }
    try {
        $result = Invoke-RestMethod -Uri "$endpoint/models" -Headers $headers -TimeoutSec 15 -MaximumRedirection 0
    }
    catch {
        $status = $_.Exception.Response.StatusCode
        throw "GET $endpoint/models failed ($status). Check routing, TLS, API root and authentication."
    }
    $ids = @($result.data | ForEach-Object { if ($_.id) { $_.id } })
    if (-not $ids.Count) { throw 'No model IDs in the response. Expected an OpenAI data[].id list.' }
    if ($ListModels) { return $ids }
    if ($ids -cnotcontains $ModelId) { throw "Model '$ModelId' not found. Check the exact ID with -ListModels." }
    Write-Host "Gateway lists $ModelId"
}

if (-not $ExePath) { $ExePath = Join-Path $PSScriptRoot 'opencode.exe' }
if (-not (Test-Path -LiteralPath $ExePath -PathType Leaf)) {
    throw 'Place this script beside opencode.exe or specify -ExePath.'
}
$model = @{
    name = $ModelId
    capabilities = @{ input = @('text'); tools = -not $NoTools }
}
if ($ContextWindow -or $MaxOutput) {
    $model.limit = @{}
    if ($ContextWindow) { $model.limit.context = $ContextWindow }
    if ($MaxOutput) { $model.limit.output = $MaxOutput }
}
$provider = @{
    name = 'LAN'
    package = '@opencode/ai/providers/openai-compatible'
    settings = @{ baseURL = $endpoint }
    models = @{ $ModelId = $model }
}
if ($ApiKeyEnv) { $provider.env = @($ApiKeyEnv) }
$selection = "opencode-lan/$ModelId"
$config = @{
    model = $selection
    providers = @{ 'opencode-lan' = $provider }
    policies = @(
        @{ action = 'provider.use'; resource = '*'; effect = 'deny' }
        @{ action = 'provider.use'; resource = 'opencode-lan'; effect = 'allow' }
        @{ action = 'websearch.use'; resource = '*'; effect = 'deny' }
    )
    update = 'disable'
    share = 'disabled'
}
if ($NoTools) {
    # Tool definitions are selected by the permission policy, not just model capabilities.
    $config.permissions = @(@{ action = '*'; resource = '*'; effect = 'deny' })
}

# Use a private server so a running OpenCode service cannot supply stale settings.
$settings = @{
    OPENCODE_CONFIG_CONTENT = ($config | ConvertTo-Json -Depth 12 -Compress)
    OPENCODE_DISABLE_MODELS_FETCH = '1'
    OPENCODE_DISABLE_AUTOUPDATE = '1'
}
$previous = @{}
try {
    foreach ($name in $settings.Keys) {
        $previous[$name] = [Environment]::GetEnvironmentVariable($name)
        [Environment]::SetEnvironmentVariable($name, $settings[$name], 'Process')
    }
    if ($Check) {
        $models = & $ExePath models --standalone
        if ($LASTEXITCODE -eq 0) {
            if ($models -cnotcontains $selection) { throw "OpenCode did not list $selection." }
            Write-Host "OpenCode lists $selection"
        }
    } elseif ($Prompt) {
        & $ExePath run --standalone -m $selection -- $Prompt
    } else {
        # Unlike "run", the TUI reads the default model from config and has no -m flag.
        & $ExePath --standalone
    }
    if ($LASTEXITCODE -ne 0) { throw "OpenCode exited with code $LASTEXITCODE." }
}
finally {
    foreach ($name in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process')
    }
}

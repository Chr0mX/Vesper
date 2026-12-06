# Shared helpers for the Vesper Windows scripts. Dot-sourced; not meant to be run directly.
# Targets Windows PowerShell 5.1 (built into Windows 11) and PowerShell 7.

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

$script:RepoRoot    = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$script:ServerDir   = Join-Path $script:RepoRoot 'server'
$script:ServerEntry = Join-Path $script:ServerDir 'dist\index.js'
$script:CliEntry    = Join-Path $script:ServerDir 'dist\cli.js'
$script:WebIndex    = Join-Path $script:RepoRoot 'web\dist\index.html'
$script:TaskName    = 'Vesper'
$script:FirewallGroup = 'Vesper'
$script:MinNode     = [version]'22.13.0'
$script:DefaultDataDir = Join-Path $env:ProgramData 'Vesper'

function Test-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    return ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Assert-Admin([string]$What) {
    if (-not (Test-Admin)) {
        throw "$What needs an elevated PowerShell. Right-click Windows PowerShell, choose 'Run as administrator', and run the script again."
    }
}

function Get-NodeExe {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $cmd) {
        throw "Node.js was not found. Install Node.js $($script:MinNode) or later (the LTS installer from nodejs.org), open a new PowerShell window and try again."
    }
    $raw = (& $cmd.Source --version).Trim()
    $version = [version]($raw.TrimStart('v'))
    if ($version -lt $script:MinNode) {
        throw "Node.js $raw is too old. Vesper needs $($script:MinNode) or later."
    }
    return $cmd.Source
}

function Resolve-DataDir([string]$DataDir) {
    if ($DataDir) { return [IO.Path]::GetFullPath($DataDir) }
    foreach ($scope in 'Process', 'Machine', 'User') {
        $v = [Environment]::GetEnvironmentVariable('VESPER_DATA_DIR', $scope)
        if ($v) { return [IO.Path]::GetFullPath($v) }
    }
    return $script:DefaultDataDir
}

function Get-EnvFile([string]$DataDir) {
    return Join-Path $DataDir 'vesper.env'
}

function Get-VesperPorts([string]$DataDir) {
    $file = Join-Path $DataDir 'vesper.config.json'
    $ports = @{ Http = 8080; Https = 8443 }
    if (Test-Path -LiteralPath $file) {
        $cfg = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($cfg.PSObject.Properties['server']) {
            if ($cfg.server.PSObject.Properties['httpPort'])  { $ports.Http  = [int]$cfg.server.httpPort }
            if ($cfg.server.PSObject.Properties['httpsPort']) { $ports.Https = [int]$cfg.server.httpsPort }
        }
    }
    return $ports
}

function Assert-Built {
    if (-not (Test-Path -LiteralPath $script:ServerEntry) -or -not (Test-Path -LiteralPath $script:WebIndex)) {
        throw "Vesper is not built yet. Run scripts\windows\install.ps1 first."
    }
}

function Invoke-Native([string]$Exe, [string[]]$Arguments, [string]$What) {
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$What failed (exit code $LASTEXITCODE)." }
}

function Get-VesperTask {
    return Get-ScheduledTask -TaskName $script:TaskName -ErrorAction SilentlyContinue
}

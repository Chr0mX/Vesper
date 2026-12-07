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
$script:DefaultPort = 1738
# All data lives in <repository>\data. .gitignore excludes it, so git never sees keys or uploads.
$script:DataDir     = Join-Path $script:RepoRoot 'data'
$script:EnvFile     = Join-Path $script:DataDir 'vesper.env'
$script:ConfigFile  = Join-Path $script:DataDir 'vesper.config.json'
# The commit the current build was made from; start.bat rebuilds when the checked-out code differs.
$script:BuildStamp  = Join-Path $script:DataDir 'built-commit.txt'
# Where versions before the move to the repository folder kept their data.
$script:OldDataDir  = Join-Path $env:ProgramData 'Vesper'

function Test-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    return ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Assert-Admin([string]$What) {
    if (-not (Test-Admin)) {
        throw "$What needs administrator rights. Use start.bat, or right-click Windows PowerShell, choose 'Run as administrator', and run the script again."
    }
}

function Get-NodeExe {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $cmd) {
        throw "Node.js was not found. Install Node.js $($script:MinNode) or later (the LTS installer from nodejs.org), open a new window and try again."
    }
    $raw = (& $cmd.Source --version).Trim()
    $version = [version]($raw.TrimStart('v'))
    if ($version -lt $script:MinNode) {
        throw "Node.js $raw is too old. Vesper needs $($script:MinNode) or later."
    }
    return $cmd.Source
}

function Read-VesperConfig {
    if (-not (Test-Path -LiteralPath $script:ConfigFile)) { return $null }
    return Get-Content -LiteralPath $script:ConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json
}

# The port of the app and the device trust page (one port for both).
function Get-VesperPort {
    $cfg = Read-VesperConfig
    if ($cfg -and $cfg.PSObject.Properties['server'] -and $cfg.server.PSObject.Properties['port']) { return [int]$cfg.server.port }
    return $script:DefaultPort
}

# 'local-ca' or 'files' serve HTTPS; 'none' serves plain HTTP only.
function Get-VesperTlsMode {
    $cfg = Read-VesperConfig
    if ($cfg -and $cfg.PSObject.Properties['tls'] -and $cfg.tls.PSObject.Properties['mode']) { return [string]$cfg.tls.mode }
    return 'local-ca'
}

function Get-VesperUrl([int]$Port) {
    if ((Get-VesperTlsMode) -eq 'none') { return "http://localhost:$Port/" }
    return "https://localhost:$Port/"
}

function Assert-Built {
    if (-not (Test-Path -LiteralPath $script:ServerEntry) -or -not (Test-Path -LiteralPath $script:WebIndex)) {
        throw "Vesper is not built yet. Run start.bat (or scripts\windows\install.ps1) first."
    }
}

function Test-Installed {
    return (Test-Path -LiteralPath $script:ServerEntry) -and (Test-Path -LiteralPath $script:WebIndex) -and (Test-Path -LiteralPath $script:EnvFile)
}

function Invoke-Native([string]$Exe, [string[]]$Arguments, [string]$What) {
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$What failed (exit code $LASTEXITCODE)." }
}

function Invoke-VesperCli([string[]]$Arguments, [string]$What) {
    $env:VESPER_DATA_DIR = $script:DataDir
    Invoke-Native (Get-NodeExe) (@('--disable-warning=ExperimentalWarning', $script:CliEntry) + $Arguments) $What
}

# The commit that is checked out, or $null when this folder is not a git checkout or git is missing.
function Get-RepoCommit {
    if (-not (Test-Path -LiteralPath (Join-Path $script:RepoRoot '.git'))) { return $null }
    $git = Get-Command git.exe -ErrorAction SilentlyContinue
    if (-not $git) { return $null }
    $out = & $git.Source -C $script:RepoRoot rev-parse HEAD 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $out) { return $null }
    return ([string]$out).Trim()
}

# $true when the build matches the checked-out code, or when that cannot be told (no git).
function Test-BuildCurrent {
    $head = Get-RepoCommit
    if (-not $head) { return $true }
    if (-not (Test-Path -LiteralPath $script:BuildStamp)) { return $false }
    return ((Get-Content -LiteralPath $script:BuildStamp -Raw).Trim() -eq $head)
}

function Save-BuildStamp {
    $head = Get-RepoCommit
    if ($head) { [IO.File]::WriteAllText($script:BuildStamp, "$head`n", (New-Object System.Text.UTF8Encoding($false))) }
}

function Get-VesperTask {
    return Get-ScheduledTask -TaskName $script:TaskName -ErrorAction SilentlyContinue
}

# Ports the Vesper firewall rules allow, or an empty list when there are none.
function Get-FirewallPorts {
    $rules = @(Get-NetFirewallRule -Group $script:FirewallGroup -ErrorAction SilentlyContinue)
    if ($rules.Count -eq 0) { return @() }
    return @($rules | Get-NetFirewallPortFilter | ForEach-Object { [string]$_.LocalPort } | Sort-Object -Unique)
}

# Only SYSTEM (the background task), Administrators and the installing account may open the data
# folder. It holds the encrypted key store, the database and uploads. Inherited permissions are removed.
function Set-DataDirAccess {
    New-Item -ItemType Directory -Force -Path $script:DataDir | Out-Null
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    Invoke-Native 'icacls.exe' @($script:DataDir, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', "*$($me):(OI)(CI)F") 'Restricting the data folder'
}

# What an installation from before the move to <repository>\data left behind.
function Get-OldInstallItems {
    $items = @()
    $machineDir = [Environment]::GetEnvironmentVariable('VESPER_DATA_DIR', 'Machine')
    if ($machineDir) { $items += [pscustomobject]@{ Kind = 'variable'; Detail = "Machine environment variable VESPER_DATA_DIR = $machineDir" } }
    # Builds before <repository>\data used a data folder next to wherever the server was started, usually server\data.
    $legacy = Join-Path $script:ServerDir 'data'
    foreach ($dir in @($script:OldDataDir, $legacy, $machineDir) | Where-Object { $_ } | Select-Object -Unique) {
        $full = [IO.Path]::GetFullPath($dir)
        if ($full -ne [IO.Path]::GetFullPath($script:DataDir) -and (Test-Path -LiteralPath $full) -and (Get-ChildItem -LiteralPath $full -Force -ErrorAction SilentlyContinue | Select-Object -First 1)) {
            $items += [pscustomobject]@{ Kind = 'folder'; Detail = $full }
        }
    }
    $task = Get-VesperTask
    if ($task) {
        $taskArgs = [string]$task.Actions[0].Arguments
        if ($taskArgs -notlike "*$($script:EnvFile)*") { $items += [pscustomobject]@{ Kind = 'task'; Detail = "Scheduled task '$($script:TaskName)' uses an old data folder" } }
    }
    $port = [string](Get-VesperPort)
    foreach ($p in Get-FirewallPorts) {
        if ($p -ne $port) { $items += [pscustomobject]@{ Kind = 'firewall'; Detail = "Firewall rule for TCP $p" } }
    }
    return $items
}

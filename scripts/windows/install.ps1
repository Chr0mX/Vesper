<#
.SYNOPSIS
    Installs or updates Vesper on this Windows machine.

.DESCRIPTION
    Installs the Node.js dependencies, builds the server and the web app, creates the data
    folder (readable only by SYSTEM, Administrators and you), writes the configuration file and
    remembers the data folder for the other scripts. Existing data and configuration are kept,
    so the script is also the update step after pulling a new version.

    Optional: -StartAtBoot registers the background task, -OpenFirewall allows the ports on
    private networks. Both can also be done later with their own scripts.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\windows\install.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\windows\install.ps1 -DataDir D:\Vesper -HttpsPort 443 -HttpPort 80 -StartAtBoot -OpenFirewall
#>
[CmdletBinding()]
param(
    [string]$DataDir,
    [ValidateRange(1, 65535)][int]$HttpPort = 8080,
    [ValidateRange(1, 65535)][int]$HttpsPort = 8443,
    [switch]$StartAtBoot,
    [switch]$OpenFirewall,
    [switch]$SkipBuild
)

. (Join-Path $PSScriptRoot '_common.ps1')

Assert-Admin 'Installing Vesper'
$node = Get-NodeExe
$npm = (Get-Command npm.cmd -ErrorAction SilentlyContinue)
if (-not $npm) { throw 'npm was not found next to Node.js. Reinstall Node.js with the default options.' }
$DataDir = Resolve-DataDir $DataDir
Write-Host "Vesper repository: $script:RepoRoot"
Write-Host "Data folder:       $DataDir"

$task = Get-VesperTask
$wasRunning = $task -and $task.State -eq 'Running'
if ($wasRunning) {
    Write-Host 'Stopping the running Vesper task for the update...'
    Stop-ScheduledTask -TaskName $script:TaskName
    Start-Sleep -Seconds 2
}

if (-not $SkipBuild) {
    Push-Location $script:RepoRoot
    try {
        Write-Host 'Installing dependencies (npm ci)...'
        Invoke-Native $npm.Source @('ci', '--no-audit', '--no-fund') 'npm ci'
        Write-Host 'Building the server and the web app...'
        Invoke-Native $npm.Source @('run', 'build') 'The build'
    } finally {
        Pop-Location
    }
}
Assert-Built

# Data folder: only SYSTEM (the background task), Administrators and the installing account may
# open it. It holds the encrypted key store, the database and uploads. Applied on every run, so a
# folder created beforehand is restricted too; inherited permissions are removed.
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
Invoke-Native 'icacls.exe' @($DataDir, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', "*$($me):(OI)(CI)F") 'Restricting the data folder'

# The other scripts and the background task find the data folder through these.
[Environment]::SetEnvironmentVariable('VESPER_DATA_DIR', $DataDir, 'Machine')
$env:VESPER_DATA_DIR = $DataDir
$envFile = Get-EnvFile $DataDir
$utf8 = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText($envFile, "VESPER_DATA_DIR=$DataDir`nVESPER_LOG_FILE=1`n", $utf8)

# Configuration file: written with the defaults on first install, then only the ports are set.
Invoke-Native $node @('--disable-warning=ExperimentalWarning', $script:CliEntry, 'init-config') 'Writing the configuration file'
$configFile = Join-Path $DataDir 'vesper.config.json'
$setPorts = @'
const fs = require('fs');
const [file, http, https] = process.argv.slice(1);
const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
cfg.server = cfg.server || {};
cfg.server.httpPort = Number(http);
cfg.server.httpsPort = Number(https);
fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
'@
Invoke-Native $node @('-e', $setPorts, $configFile, "$HttpPort", "$HttpsPort") 'Setting the ports'

if ($StartAtBoot) {
    & (Join-Path $PSScriptRoot 'register-task.ps1') -DataDir $DataDir
} elseif ($wasRunning) {
    Start-ScheduledTask -TaskName $script:TaskName
    Write-Host 'The Vesper task was started again.'
}
if ($OpenFirewall) {
    & (Join-Path $PSScriptRoot 'firewall.ps1') -DataDir $DataDir
}

Write-Host ''
Write-Host 'Vesper is installed.' -ForegroundColor Green
Write-Host "  Configuration: $configFile"
if (-not $StartAtBoot -and -not $wasRunning) {
    Write-Host '  Start it now:   powershell -ExecutionPolicy Bypass -File scripts\windows\run.ps1'
    Write-Host '  Start at boot:  powershell -ExecutionPolicy Bypass -File scripts\windows\register-task.ps1'
}
if (-not $OpenFirewall) {
    Write-Host '  LAN access:     powershell -ExecutionPolicy Bypass -File scripts\windows\firewall.ps1'
}
Write-Host "  Then open https://localhost:$HttpsPort/ on this PC to create the administrator account."

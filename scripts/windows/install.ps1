<#
.SYNOPSIS
    Installs or updates Vesper in this repository folder.

.DESCRIPTION
    Installs the Node.js dependencies, builds the server and the web app, creates the data folder
    <repository>\data (readable only by SYSTEM, Administrators and you; ignored by git) and writes
    the configuration file there. Existing data and configuration are kept, so the script is also
    the update step after pulling a new version. start.bat runs it for you when needed.

    -Port sets the port of the app and the device trust page (default 1738; the configured port
    is kept on updates). -StartAtBoot registers the background task, -OpenFirewall allows the port
    on private networks. Both can also be done later with their own scripts.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\windows\install.ps1 -StartAtBoot -OpenFirewall

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\windows\install.ps1 -Port 8443
#>
[CmdletBinding()]
param(
    [ValidateRange(1, 65535)][int]$Port = 0,
    [switch]$StartAtBoot,
    [switch]$OpenFirewall,
    [switch]$SkipBuild
)

. (Join-Path $PSScriptRoot '_common.ps1')

Assert-Admin 'Installing Vesper'
$null = Get-NodeExe
$npm = (Get-Command npm.cmd -ErrorAction SilentlyContinue)
if (-not $npm) { throw 'npm was not found next to Node.js. Reinstall Node.js with the default options.' }
Write-Host "Vesper folder: $script:RepoRoot"
Write-Host "Data folder:   $script:DataDir"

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

Set-DataDirAccess
if (-not $SkipBuild) { Save-BuildStamp }

# Earlier versions pointed every process at C:\ProgramData\Vesper through this machine variable.
# Node gives an existing variable priority over the env file, so it has to go.
$machineDir = [Environment]::GetEnvironmentVariable('VESPER_DATA_DIR', 'Machine')
if ($machineDir) {
    [Environment]::SetEnvironmentVariable('VESPER_DATA_DIR', $null, 'Machine')
    Write-Warning "Removed the machine variable VESPER_DATA_DIR ($machineDir). Data in that folder is not used any more; cleanup-old.bat moves or deletes it."
}
$env:VESPER_DATA_DIR = $script:DataDir
$utf8 = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText($script:EnvFile, "VESPER_DATA_DIR=$($script:DataDir)`nVESPER_LOG_FILE=1`n", $utf8)

Invoke-VesperCli @('init-config') 'Writing the configuration file'
if ($Port -gt 0) {
    Invoke-VesperCli @('set-port', "$Port") 'Setting the port'
}
$Port = Get-VesperPort

if ($StartAtBoot -or $task) {
    # Registering again also points an older task at this folder.
    & (Join-Path $PSScriptRoot 'register-task.ps1') -NoStart:(-not ($StartAtBoot -or $wasRunning))
}
if ($OpenFirewall -or @(Get-FirewallPorts).Count -gt 0) {
    & (Join-Path $PSScriptRoot 'firewall.ps1')
}

Write-Host ''
Write-Host 'Vesper is installed.' -ForegroundColor Green
Write-Host "  Configuration: $($script:ConfigFile)"
Write-Host "  Address:       $(Get-VesperUrl $Port)"
if (-not $StartAtBoot -and -not $task) {
    Write-Host '  Start it:      start.bat'
}
if (@(Get-OldInstallItems).Count -gt 0) {
    Write-Warning 'Parts of an older installation are still on this PC. Run cleanup-old.bat to remove them.'
}

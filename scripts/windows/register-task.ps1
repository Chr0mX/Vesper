<#
.SYNOPSIS
    Runs Vesper in the background: starts at boot, before anyone signs in, and restarts after a crash.

.DESCRIPTION
    Registers a Task Scheduler task named "Vesper" that runs node.exe as SYSTEM. Node is started
    directly, without a wrapper, so stopping the task stops the server. Output goes to
    <data folder>\logs\server.log (rotated at 10 MB).

    Manage it with:
      Start-ScheduledTask -TaskName Vesper
      Stop-ScheduledTask  -TaskName Vesper
      Get-ScheduledTask   -TaskName Vesper | Get-ScheduledTaskInfo
    Remove it with unregister-task.ps1.
#>
[CmdletBinding()]
param(
    [string]$DataDir,
    [switch]$NoStart
)

. (Join-Path $PSScriptRoot '_common.ps1')

Assert-Admin 'Registering the background task'
$node = Get-NodeExe
Assert-Built
$DataDir = Resolve-DataDir $DataDir
$envFile = Get-EnvFile $DataDir
if (-not (Test-Path -LiteralPath $envFile)) {
    throw "No Vesper installation was found in $DataDir. Run scripts\windows\install.ps1 first, or pass -DataDir."
}
if ($node -like "$env:USERPROFILE*") {
    Write-Warning "Node.js is installed in your user profile ($node). The task runs as SYSTEM and uses this path; if a Node version manager later moves or removes it, the task will not start. The installer from nodejs.org puts Node in Program Files."
}

$arguments = "--env-file=`"$envFile`" --disable-warning=ExperimentalWarning `"$($script:ServerEntry)`""
$action = New-ScheduledTaskAction -Execute $node -Argument $arguments -WorkingDirectory $script:ServerDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew

$existing = Get-VesperTask
if ($existing) {
    if ($existing.State -eq 'Running') { Stop-ScheduledTask -TaskName $script:TaskName }
    Unregister-ScheduledTask -TaskName $script:TaskName -Confirm:$false
}
Register-ScheduledTask -TaskName $script:TaskName -Description 'Vesper iOS signing server' `
    -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
Write-Host "Registered the scheduled task '$($script:TaskName)'. It starts at every boot." -ForegroundColor Green

if (-not $NoStart) {
    Start-ScheduledTask -TaskName $script:TaskName
    $ports = Get-VesperPorts $DataDir
    $ok = $false
    for ($i = 0; $i -lt 30 -and -not $ok; $i++) {
        Start-Sleep -Seconds 1
        $ok = [bool](Get-NetTCPConnection -State Listen -LocalPort $ports.Https -ErrorAction SilentlyContinue)
    }
    if ($ok) {
        Write-Host "Vesper is running: https://localhost:$($ports.Https)/"
    } else {
        Write-Warning "Vesper did not start listening on port $($ports.Https) within 30 seconds. Check $(Join-Path $DataDir 'logs\server.log')."
    }
}

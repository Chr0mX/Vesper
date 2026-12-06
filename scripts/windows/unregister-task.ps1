<#
.SYNOPSIS
    Stops Vesper and removes its background task. The data folder is not touched.
#>
[CmdletBinding()]
param()

. (Join-Path $PSScriptRoot '_common.ps1')

Assert-Admin 'Removing the background task'
$task = Get-VesperTask
if (-not $task) {
    Write-Host "There is no scheduled task named '$($script:TaskName)'."
    return
}
if ($task.State -eq 'Running') { Stop-ScheduledTask -TaskName $script:TaskName }
Unregister-ScheduledTask -TaskName $script:TaskName -Confirm:$false
Write-Host "Removed the scheduled task '$($script:TaskName)'. Vesper's data is unchanged."

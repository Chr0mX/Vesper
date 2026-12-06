<#
.SYNOPSIS
    Runs Vesper in this window. Press Ctrl+C to stop it.

.DESCRIPTION
    Starts the server in the foreground with the data folder chosen at install time. Use it for a
    first test or for troubleshooting; register-task.ps1 runs Vesper in the background at boot.
    Output is shown here and also written to <data folder>\logs\server.log.
#>
[CmdletBinding()]
param(
    [string]$DataDir
)

. (Join-Path $PSScriptRoot '_common.ps1')

$node = Get-NodeExe
Assert-Built
$DataDir = Resolve-DataDir $DataDir
$envFile = Get-EnvFile $DataDir
if (-not (Test-Path -LiteralPath $envFile)) {
    throw "No Vesper installation was found in $DataDir. Run scripts\windows\install.ps1 first, or pass -DataDir."
}
$task = Get-VesperTask
if ($task -and $task.State -eq 'Running') {
    throw "The Vesper background task is already running and uses the same ports. Stop it first: Stop-ScheduledTask -TaskName $script:TaskName"
}

Push-Location $script:ServerDir
try {
    & $node "--env-file=$envFile" '--disable-warning=ExperimentalWarning' $script:ServerEntry
    $code = $LASTEXITCODE
} finally {
    Pop-Location
}
exit $code

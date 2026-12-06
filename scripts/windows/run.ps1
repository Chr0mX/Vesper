<#
.SYNOPSIS
    Runs Vesper in this window. Press Ctrl+C to stop it.

.DESCRIPTION
    Starts the server in the foreground with the data in <repository>\data. start.bat does the
    same and also installs, opens the browser and uses the background task when there is one.
    Output is shown here and also written to <repository>\data\logs\server.log.
#>
[CmdletBinding()]
param()

. (Join-Path $PSScriptRoot '_common.ps1')

$node = Get-NodeExe
Assert-Built
if (-not (Test-Path -LiteralPath $script:EnvFile)) {
    throw "Vesper is not installed in $($script:RepoRoot) yet. Run start.bat first."
}
$task = Get-VesperTask
if ($task -and $task.State -eq 'Running') {
    throw "The Vesper background task is already running on the same port. Stop it first: Stop-ScheduledTask -TaskName $script:TaskName"
}

# A variable left by an older version would win over the env file.
$env:VESPER_DATA_DIR = $script:DataDir
Push-Location $script:ServerDir
try {
    & $node "--env-file=$($script:EnvFile)" '--disable-warning=ExperimentalWarning' $script:ServerEntry
    $code = $LASTEXITCODE
} finally {
    Pop-Location
}
exit $code

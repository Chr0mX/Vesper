<#
.SYNOPSIS
    Updates Vesper from GitHub and starts it. Used by update.bat in the repository root.

.DESCRIPTION
    Stops a running Vesper from this folder, runs "git pull --ff-only", then start.ps1, which
    rebuilds because the code changed and starts Vesper again. Data and configuration are kept.
    Stops without changing anything when there are local changes, or when the pull cannot be a
    plain fast-forward (for example after the branch history was rewritten); the message says
    what to run then.
#>
[CmdletBinding()]
param(
    [switch]$NoBrowser
)

. (Join-Path $PSScriptRoot '_common.ps1')

$git = Get-Command git.exe -ErrorAction SilentlyContinue
if (-not $git) { throw 'Git was not found. Install Git for Windows, or download the new version as a zip.' }
if (-not (Test-Path -LiteralPath (Join-Path $script:RepoRoot '.git'))) { throw "$($script:RepoRoot) is not a git checkout, so it cannot be updated with git." }

function Invoke-Git([string[]]$GitArguments) {
    & $git.Source -C $script:RepoRoot @GitArguments
    if ($LASTEXITCODE -ne 0) { throw "git $($GitArguments -join ' ') failed (exit code $LASTEXITCODE)." }
}

$changes = (& $git.Source -C $script:RepoRoot status --porcelain) -join "`n"
if ($changes.Trim()) {
    throw "There are local changes in $($script:RepoRoot), so nothing was updated. Commit or discard them first (git status shows them)."
}

$branch = ((& $git.Source -C $script:RepoRoot rev-parse --abbrev-ref HEAD) -join '').Trim()
Write-Host "Updating branch $branch..."
Invoke-Git @('fetch', 'origin')
& $git.Source -C $script:RepoRoot pull --ff-only origin $branch
if ($LASTEXITCODE -ne 0) {
    throw "The update is not a plain fast-forward (the branch history changed on GitHub). To take GitHub's version, run: git fetch origin; git reset --hard origin/$branch. This discards local commits in this folder but not the data folder."
}

# Stop the running Vesper from this folder, so the rebuild replaces files nobody is using.
$task = Get-VesperTask
if ($task -and $task.State -eq 'Running') {
    Write-Host 'Stopping the Vesper background task...'
    try { Stop-ScheduledTask -TaskName $script:TaskName; Start-Sleep -Seconds 2 } catch { Write-Warning "Could not stop the task: $($_.Exception.Message)" }
}
$entry = $script:ServerEntry
foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($entry) })) {
    Write-Host "Stopping the running Vesper (process $($p.ProcessId))..."
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}
Start-Sleep -Seconds 1

# start.ps1 notices that the code changed since the last build and rebuilds before it starts.
if ($NoBrowser) { & (Join-Path $PSScriptRoot 'start.ps1') -NoBrowser } else { & (Join-Path $PSScriptRoot 'start.ps1') }
exit $LASTEXITCODE

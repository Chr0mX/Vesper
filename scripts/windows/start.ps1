<#
.SYNOPSIS
    Starts Vesper and opens it in the browser. Used by start.bat in the repository root.

.DESCRIPTION
    - Not installed yet, -Install, or the checked-out code differs from the last build (after git pull): asks for administrator rights once and runs install.ps1
      with -OpenFirewall in a separate window, then continues.
    - -Port <n>: changes the port (default 1738) before starting. The port can also be changed
      while Vesper runs, under System settings > Port.
    - The firewall rule follows the configured port; if they differ, it is updated (this asks for
      administrator rights).
    - Background task registered (register-task.ps1): starts or restarts the task.
    - Otherwise: runs the server in this window. Press Ctrl+C to stop it.

    The browser opens once the server accepts connections, unless -NoBrowser is given.
#>
[CmdletBinding()]
param(
    [ValidateRange(0, 65535)][int]$Port = 0,
    [switch]$Install,
    [switch]$NoBrowser,
    [switch]$ElevatedInstall,
    [switch]$ElevatedFirewall
)

. (Join-Path $PSScriptRoot '_common.ps1')

function Invoke-Elevated([string]$Arguments, [switch]$Hidden) {
    $ps = Join-Path $PSHOME 'powershell.exe'
    if (-not (Test-Path -LiteralPath $ps)) { $ps = (Get-Process -Id $PID).Path }
    $options = @{ FilePath = $ps; ArgumentList = $Arguments; Verb = 'RunAs'; Wait = $true; PassThru = $true }
    if ($Hidden) { $options.WindowStyle = 'Hidden' }
    try {
        $p = Start-Process @options
    } catch [System.ComponentModel.Win32Exception] {
        if ($_.Exception.NativeErrorCode -eq 1223) { throw 'Administrator rights were declined, so nothing was changed.' }
        throw
    }
    return $p.ExitCode
}

function Test-Port([int]$Number) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $attempt = $client.ConnectAsync('127.0.0.1', $Number)
        return ($attempt.Wait(500) -and $client.Connected)
    } catch {
        return $false
    } finally {
        $client.Dispose()
    }
}

function Wait-Port([int]$Number, [int]$Seconds, $Process) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        if ($Process -and $Process.HasExited) { return $false }
        if (Test-Port $Number) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

function Open-Browser([string]$Url) {
    if ($NoBrowser -or -not $Url) { return }
    Write-Host "Opening $Url"
    Start-Process $Url
}

# Second stages: run in the elevated windows opened below.
if ($ElevatedInstall -or $ElevatedFirewall) {
    try {
        if ($ElevatedInstall) {
            $installArgs = @{ OpenFirewall = $true }
            if ($Port -gt 0) { $installArgs.Port = $Port }
            & (Join-Path $PSScriptRoot 'install.ps1') @installArgs
        } else {
            & (Join-Path $PSScriptRoot 'firewall.ps1')
        }
        exit 0
    } catch {
        Write-Host ''
        Write-Host "Failed: $($_.Exception.Message)" -ForegroundColor Red
        Read-Host 'Press Enter to close this window'
        exit 1
    }
}

$null = Get-NodeExe
$portChanged = $false
$old = @(Get-OldInstallItems | Where-Object { $_.Kind -ne 'firewall' })
if ($old.Count -gt 0) {
    Write-Warning 'An older Vesper installation left these behind (run cleanup-old.bat to move or remove them):'
    foreach ($item in $old) { Write-Warning "  $($item.Detail)" }
}

$stale = (Test-Installed) -and -not (Test-BuildCurrent)
if ($stale -and -not $Install) { Write-Host 'The code changed since the last build (for example after git pull).' }
if ($Install -or $stale -or -not (Test-Installed)) {
    Write-Host 'Vesper needs to be installed or rebuilt. Windows asks for administrator rights;'
    Write-Host 'the installation runs in a separate window and takes a few minutes.'
    if (Test-Admin) {
        $installArgs = @{ OpenFirewall = $true }
        if ($Port -gt 0) { $installArgs.Port = $Port }
        & (Join-Path $PSScriptRoot 'install.ps1') @installArgs
    } else {
        $portArg = if ($Port -gt 0) { " -Port $Port" } else { '' }
        $code = Invoke-Elevated "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -ElevatedInstall$portArg"
        if ($null -ne $code -and $code -ne 0) { throw "The installation did not finish (exit code $code)." }
    }
    if (-not (Test-Installed)) { throw "Vesper is still not installed in $($script:RepoRoot). See the installation window for the error." }
    Write-Host 'Installation finished.' -ForegroundColor Green
} elseif ($Port -gt 0 -and $Port -ne (Get-VesperPort)) {
    Invoke-VesperCli @('set-port', "$Port") 'Setting the port'
    $portChanged = $true
}
$Port = Get-VesperPort
$url = Get-VesperUrl $Port

# The firewall rule must allow the configured port, also after a change in System settings.
$fwPorts = @(Get-FirewallPorts)
if ($fwPorts.Count -gt 0 -and ($fwPorts.Count -ne 1 -or $fwPorts[0] -ne [string]$Port)) {
    Write-Host "Updating the firewall rule to port $Port..."
    if (Test-Admin) {
        & (Join-Path $PSScriptRoot 'firewall.ps1')
    } else {
        try {
            $null = Invoke-Elevated "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -ElevatedFirewall"
        } catch {
            Write-Warning "The firewall rule was not updated: $($_.Exception.Message) Other devices may not reach port $Port."
        }
    }
}

$task = Get-VesperTask
if ($task) {
    $restart = $task.State -eq 'Running' -and $portChanged
    if ($task.State -ne 'Running' -or $restart) {
        Write-Host ($(if ($restart) { 'Restarting the Vesper background task on the new port...' } else { 'Starting the Vesper background task...' }))
        $command = "$(if ($restart) { "Stop-ScheduledTask -TaskName $($script:TaskName); Start-Sleep -Seconds 2; " } else { '' })Start-ScheduledTask -TaskName $($script:TaskName)"
        try {
            Invoke-Expression $command
        } catch {
            $code = Invoke-Elevated "-NoProfile -Command $command" -Hidden
            if ($null -ne $code -and $code -ne 0) { throw "Starting the background task failed (exit code $code)." }
        }
    } else {
        Write-Host 'The Vesper background task is already running.'
    }
    if (-not (Wait-Port $Port 60 $null)) {
        throw "Vesper did not answer on port $Port within 60 seconds. Check $(Join-Path $script:DataDir 'logs\server.log')."
    }
    Write-Host "Vesper is running in the background at $url"
    Write-Host "Stop it with: Stop-ScheduledTask -TaskName $($script:TaskName)"
    Open-Browser $url
    exit 0
}

if (Test-Port $Port) {
    throw "Another program is already listening on port $Port. If Vesper is already running in another window, use that one. Otherwise choose another port: start.bat -Port <number>"
}

Write-Host "Data folder: $($script:DataDir)"
Write-Host "Starting Vesper at $url in this window. Press Ctrl+C to stop it."
Write-Host ''
# A variable left by an older version would win over the env file.
$env:VESPER_DATA_DIR = $script:DataDir
$nodeArgs = "`"--env-file=$($script:EnvFile)`" --disable-warning=ExperimentalWarning `"$($script:ServerEntry)`""
$server = Start-Process -FilePath (Get-NodeExe) -ArgumentList $nodeArgs -WorkingDirectory $script:ServerDir -NoNewWindow -PassThru
$null = $server.Handle  # keeps the handle open so ExitCode is available after exit
if (Wait-Port $Port 60 $server) { Open-Browser $url }
$server.WaitForExit()
exit $server.ExitCode

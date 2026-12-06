<#
.SYNOPSIS
    Starts Vesper and opens it in the browser. Used by start.bat in the repository root.

.DESCRIPTION
    - Not installed yet (or -Install): asks for administrator rights once and runs install.ps1
      with -OpenFirewall in a separate window, then continues.
    - Background task registered (register-task.ps1): starts the task if it is not running,
      asking for administrator rights if Windows requires them.
    - Otherwise: runs the server in this window. Press Ctrl+C to stop it.

    The browser opens once the server accepts connections, unless -NoBrowser is given.
#>
[CmdletBinding()]
param(
    [switch]$Install,
    [switch]$NoBrowser,
    [switch]$ElevatedInstall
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
        if ($_.Exception.NativeErrorCode -eq 1223) { throw 'Administrator rights were declined, so Vesper was not changed.' }
        throw
    }
    return $p.ExitCode
}

function Test-Port([int]$Port) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $attempt = $client.ConnectAsync('127.0.0.1', $Port)
        return ($attempt.Wait(500) -and $client.Connected)
    } catch {
        return $false
    } finally {
        $client.Dispose()
    }
}

# The HTTPS listener starts before the HTTP one, so once HTTP answers the HTTPS state is final.
function Wait-VesperUrl($Ports, [int]$Seconds, $Process) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        if ($Process -and $Process.HasExited) { return $null }
        if (Test-Port $Ports.Http) {
            if (Test-Port $Ports.Https) { return "https://localhost:$($Ports.Https)/" }
            return "http://localhost:$($Ports.Http)/"
        }
        Start-Sleep -Milliseconds 500
    }
    return $null
}

function Open-Browser([string]$Url) {
    if ($NoBrowser -or -not $Url) { return }
    Write-Host "Opening $Url"
    Start-Process $Url
}

# Second stage: runs in the elevated window opened below.
if ($ElevatedInstall) {
    try {
        & (Join-Path $PSScriptRoot 'install.ps1') -OpenFirewall
        exit 0
    } catch {
        Write-Host ''
        Write-Host "Installation failed: $($_.Exception.Message)" -ForegroundColor Red
        Read-Host 'Press Enter to close this window'
        exit 1
    }
}

$null = Get-NodeExe
$DataDir = Resolve-DataDir ''
$envFile = Get-EnvFile $DataDir
$built = (Test-Path -LiteralPath $script:ServerEntry) -and (Test-Path -LiteralPath $script:WebIndex)

if ($Install -or -not $built -or -not (Test-Path -LiteralPath $envFile)) {
    Write-Host 'Vesper needs to be installed or rebuilt. Windows will ask for administrator rights;'
    Write-Host 'the installation runs in a separate window and takes a few minutes.'
    if (Test-Admin) {
        & (Join-Path $PSScriptRoot 'install.ps1') -OpenFirewall
    } else {
        $code = Invoke-Elevated "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -ElevatedInstall"
        if ($null -ne $code -and $code -ne 0) { throw "The installation did not finish (exit code $code)." }
    }
    # install.ps1 stores the data folder in the machine environment; read it again.
    $DataDir = Resolve-DataDir ''
    $envFile = Get-EnvFile $DataDir
    Write-Host 'Installation finished.' -ForegroundColor Green
}
Assert-Built
if (-not (Test-Path -LiteralPath $envFile)) {
    throw "No Vesper configuration was found in $DataDir after installing."
}
$ports = Get-VesperPorts $DataDir

$task = Get-VesperTask
if ($task) {
    if ($task.State -ne 'Running') {
        Write-Host "Starting the Vesper background task..."
        try {
            Start-ScheduledTask -TaskName $script:TaskName
        } catch {
            $code = Invoke-Elevated "-NoProfile -Command Start-ScheduledTask -TaskName $($script:TaskName)" -Hidden
            if ($null -ne $code -and $code -ne 0) { throw "Starting the background task failed (exit code $code)." }
        }
    } else {
        Write-Host 'The Vesper background task is already running.'
    }
    $url = Wait-VesperUrl $ports 60 $null
    if (-not $url) {
        throw "Vesper did not answer on port $($ports.Http) within 60 seconds. Check $(Join-Path $DataDir 'logs\server.log')."
    }
    Write-Host "Vesper is running in the background. Stop it with: Stop-ScheduledTask -TaskName $($script:TaskName)"
    Open-Browser $url
    exit 0
}

foreach ($port in $ports.Https, $ports.Http) {
    if (Test-Port $port) {
        throw "Another program is already listening on port $port. If Vesper is already running in another window, use that one, or close it first."
    }
}

Write-Host "Data folder: $DataDir"
Write-Host 'Starting Vesper in this window. Press Ctrl+C to stop it.'
Write-Host ''
$nodeArgs = "`"--env-file=$envFile`" --disable-warning=ExperimentalWarning `"$($script:ServerEntry)`""
$server = Start-Process -FilePath (Get-NodeExe) -ArgumentList $nodeArgs -WorkingDirectory $script:ServerDir -NoNewWindow -PassThru
$null = $server.Handle  # keeps the handle open so ExitCode is available after exit
$url = Wait-VesperUrl $ports 60 $server
Open-Browser $url
$server.WaitForExit()
exit $server.ExitCode
